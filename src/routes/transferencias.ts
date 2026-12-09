// Transferência entre contas: o histórico e o saque/depósito da carteira à mão.
// As demais transferências são criadas, ligadas e desfeitas pela linha do
// extrato (movimentosBancarios.ts).

import { Router } from 'express';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import { ErroTransferencia, historicoDaTransferencia } from '../services/extrato/transferencia';
import { desfazerSaqueOuDeposito, listarSaquesEDepositos, registrarSaqueOuDeposito } from '../services/saqueEDeposito';
import { ErroIdempotencia, executarIdempotente, lerChave } from '../services/idempotencia';
import { hojeNoFuso } from '../utils/fuso';
import { ehNumeroValido } from '../utils/numero';

const router = Router();

const ehId = (valor: unknown): valor is number => Number.isInteger(valor) && (valor as number) > 0;
const ehDataValida = (valor: unknown): valor is string =>
  typeof valor === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(valor) && !isNaN(Date.parse(valor));

function responderErro(err: unknown, res: any, next: any) {
  if (err instanceof ErroIdempotencia) return res.status(err.status).json({ erro: err.message });
  if (err instanceof ErroTransferencia) return res.status(err.status).json({ erro: err.message });
  next(err);
}

router.get('/', autenticar, async (req, res, next) => {
  try {
    const carteiraId = Number(req.query.carteira_id);
    if (!ehId(carteiraId)) return res.status(400).json({ erro: 'carteira_id é obrigatório' });
    res.json(await listarSaquesEDepositos(pool, (req as any).usuario.id, carteiraId));
  } catch (err) {
    responderErro(err, res, next);
  }
});

router.post('/', autenticar, async (req, res, next) => {
  try {
    const usuario = (req as any).usuario;
    lerChave(req);
    const { conta_origem_id, conta_destino_id, valor, data } = req.body ?? {};
    if (!ehId(conta_origem_id) || !ehId(conta_destino_id)) {
      return res.status(400).json({ erro: 'conta_origem_id e conta_destino_id são obrigatórios' });
    }
    const centavos = ehNumeroValido(valor) ? Math.round(valor * 100) : 0;
    if (centavos <= 0) return res.status(400).json({ erro: 'valor deve ser maior que zero' });
    if (!ehDataValida(data)) return res.status(400).json({ erro: 'data deve estar no formato AAAA-MM-DD' });
    if (data > hojeNoFuso(usuario.fuso_horario)) return res.status(400).json({ erro: 'A data não pode ser futura.' });

    const r = await executarIdempotente(pool as any, req, usuario.id, async (client) => {
      const id = await registrarSaqueOuDeposito(client, usuario.id, {
        contaOrigemId: conta_origem_id, contaDestinoId: conta_destino_id, centavos, data,
      });
      return { status: 201, corpo: { id } };
    });
    res.status(r.status).json(r.corpo);
  } catch (err) {
    responderErro(err, res, next);
  }
});

router.delete('/:id', autenticar, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!ehId(id)) return res.status(400).json({ erro: 'id inválido' });
    await desfazerSaqueOuDeposito(pool, (req as any).usuario.id, id);
    res.status(204).send();
  } catch (err) {
    responderErro(err, res, next);
  }
});

router.get('/:id/historico', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const id = Number(req.params.id);
    if (!ehId(id)) return res.status(400).json({ erro: 'id inválido' });
    res.json(await historicoDaTransferencia(pool, pessoaId, id));
  } catch (err) {
    responderErro(err, res, next);
  }
});

export default router;
