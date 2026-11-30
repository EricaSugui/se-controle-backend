// Despesas dedutíveis (P3, C4a/b). Plano: se-controle-workspace,
// docs/planos/comprovantes.md, seção 13.

import { Router, type NextFunction, type Response } from 'express';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import { armazenamentoS3, configurado } from '../services/comprovantes/armazenamento';
import { nomeDoPacoteFiscal } from '../services/fiscal/pacote';
import { escreverPacoteFiscal, prepararPacoteFiscal } from '../services/fiscal/pacoteServico';
import { decidir, ErroFiscal, listarNaturezas, revisao, type FiltroRevisao } from '../services/fiscal/servico';

const router = Router();

const lerId = (v: unknown) => (/^\d+$/.test(String(v)) ? Number(v) : null);

function tratar(err: unknown, res: Response, next: NextFunction) {
  if (err instanceof ErroFiscal) return res.status(err.status).json({ erro: err.message });
  next(err);
}

// Naturezas fiscais do país da casa, com as categorias que as sugerem.
// naturezas vazias = país sem catálogo (o app esconde a marcação).
router.get('/naturezas', autenticar, async (req, res, next) => {
  try {
    const casaId = lerId(req.query.casa_id);
    if (casaId === null) return res.status(400).json({ erro: 'casa_id é obrigatório' });
    res.json(await listarNaturezas(pool, (req as any).usuario.id, casaId));
  } catch (err) {
    tratar(err, res, next);
  }
});

// Tela "Revisar dedutíveis": despesas do ano que a categoria sugere como
// possivelmente dedutíveis, ou já decididas. ?casa_id&ano[&situacao][&beneficiario_id]
router.get('/revisao', autenticar, async (req, res, next) => {
  try {
    const casaId = lerId(req.query.casa_id);
    const ano = lerId(req.query.ano);
    if (casaId === null || ano === null) return res.status(400).json({ erro: 'casa_id e ano são obrigatórios' });
    const situacao = (req.query.situacao ?? 'pendentes') as NonNullable<FiltroRevisao['situacao']>;
    if (!['pendentes', 'dedutiveis', 'nao_dedutiveis', 'todas'].includes(situacao)) {
      return res.status(400).json({ erro: "situacao deve ser 'pendentes', 'dedutiveis', 'nao_dedutiveis' ou 'todas'" });
    }
    const beneficiarioId = req.query.beneficiario_id === undefined ? undefined : lerId(req.query.beneficiario_id);
    if (beneficiarioId === null) return res.status(400).json({ erro: 'beneficiario_id inválido' });
    res.json(await revisao(pool, (req as any).usuario.id, { casaId, ano, situacao, beneficiarioId }));
  } catch (err) {
    tratar(err, res, next);
  }
});

// Pacote fiscal para o contador: ZIP com os comprovantes das despesas marcadas
// como dedutíveis (pastas por beneficiário e natureza), resumo, prestadores,
// índice e LEIA-ME. ?casa_id&de&ate[&beneficiario_id]. O período vale pela data
// da despesa. Depende do armazenamento de comprovantes (503 sem ele).
router.get('/pacote', autenticar, async (req, res, next) => {
  try {
    if (!configurado()) return res.status(503).json({ erro: 'Comprovantes não estão disponíveis neste ambiente', codigo: 'comprovantes_indisponivel' });
    const casaId = lerId(req.query.casa_id);
    if (casaId === null) return res.status(400).json({ erro: 'casa_id é obrigatório' });
    const beneficiarioId = req.query.beneficiario_id === undefined ? undefined : lerId(req.query.beneficiario_id);
    if (beneficiarioId === null) return res.status(400).json({ erro: 'beneficiario_id inválido' });
    const de = String(req.query.de ?? '');
    const ate = String(req.query.ate ?? '');

    // tudo que pode falhar (membro, datas, vazio, limite) falha antes do primeiro byte
    const pacote = await prepararPacoteFiscal(pool, (req as any).usuario.id, { casaId, de, ate, beneficiarioId });

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${nomeDoPacoteFiscal(casaId, de, ate)}"`);
    res.setHeader('Cache-Control', 'no-store'); // tem CPF e dados pessoais
    await escreverPacoteFiscal(pacote, armazenamentoS3, res, new Date().toISOString().slice(0, 10));
  } catch (err) {
    // já começou a enviar o ZIP: não dá para trocar o status, só cortar a conexão
    if (res.headersSent) return void res.destroy(err as Error);
    tratar(err, res, next);
  }
});

export default router;

// PUT /compras/:compraId/fiscal: a decisão final da despesa. Rota própria
// porque o PUT da despesa recria as parcelas e aqui nada de valor muda.
export const compraFiscalRouter = Router({ mergeParams: true });

compraFiscalRouter.put('/', autenticar, async (req, res, next) => {
  try {
    const compraId = lerId((req.params as any).compraId);
    if (compraId === null) return res.status(400).json({ erro: 'id inválido' });
    const corpo = req.body ?? {};
    if (!('fiscal_status' in corpo)) return res.status(400).json({ erro: 'fiscal_status é obrigatório (use null para voltar a "sem revisão")' });
    const inteiroOuNulo = (v: unknown) => v === undefined || v === null || Number.isInteger(v);
    if (!inteiroOuNulo(corpo.natureza_fiscal_id) || !inteiroOuNulo(corpo.beneficiario_id)) {
      return res.status(400).json({ erro: 'natureza_fiscal_id e beneficiario_id devem ser números' });
    }
    res.json(
      await decidir(pool, (req as any).usuario.id, compraId, {
        fiscal_status: corpo.fiscal_status,
        natureza_fiscal_id: corpo.natureza_fiscal_id,
        beneficiario_id: corpo.beneficiario_id,
      })
    );
  } catch (err) {
    tratar(err, res, next);
  }
});
