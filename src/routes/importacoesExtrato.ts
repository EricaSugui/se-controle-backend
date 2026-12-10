// Importação de extrato de conta (P4a). Plano: se-controle-workspace,
// docs/planos/importacao-extrato-p4a.md, seção 7.
//
// O arquivo chega em base64 (o .xls do BTG é binário) e é lido no back. O
// arquivo em si não é guardado: só as linhas lidas.

import { Router } from 'express';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import { lerExtratoArquivo, FormatoNaoReconhecido, FORMATOS_FATURA, PdfComSenha } from '../services/extrato';
import { acessoConta } from '../services/extrato/acessoConta';
import { importarExtrato } from '../services/extrato/importar';
import { nomeConfere } from '../services/extrato/titular';
import { lerLote, listarMovimentos, type Filtro } from '../services/extrato/revisao';
import { conferirSaldo } from '../services/conferenciaSaldo';
import { hojeNoFuso } from '../utils/fuso';
import { clienteSuporta } from '../services/moedaDaCasa';
import { semDespesaSql } from '../services/extrato/vinculos';
import { ErroExclusao, excluirImportacao, previaDaExclusao } from '../services/extrato/excluirImportacao';

const router = Router();

export const TAMANHO_MAXIMO = 1024 * 1024; // 1 MB, já decodificado

function decodificarBase64(valor: string): Buffer | null {
  const limpo = valor.replace(/^data:[^;]*;base64,/, '').replace(/\s/g, '');
  if (limpo === '' || !/^[A-Za-z0-9+/]*={0,2}$/.test(limpo)) return null;
  return Buffer.from(limpo, 'base64');
}

router.post('/', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    // senha: só para abrir arquivo protegido (PDF ou .xlsx), em memória; nunca gravada nem logada
    // nome_arquivo ainda pode vir (app antigo), mas não é lido nem gravado
    const { cartao_conta_id, nome_arquivo, conteudo_base64, senha, confirmar_titular } = req.body ?? {};
    if (senha !== undefined && senha !== null && (typeof senha !== 'string' || senha.length > 200)) {
      return res.status(400).json({ erro: 'senha inválida' });
    }

    if (!Number.isInteger(cartao_conta_id) || typeof conteudo_base64 !== 'string') {
      return res.status(400).json({ erro: 'cartao_conta_id e conteudo_base64 são obrigatórios' });
    }
    if (nome_arquivo !== undefined && nome_arquivo !== null && typeof nome_arquivo !== 'string') {
      return res.status(400).json({ erro: 'nome_arquivo deve ser texto' });
    }

    const bytes = decodificarBase64(conteudo_base64);
    if (!bytes || bytes.length === 0) return res.status(400).json({ erro: 'conteudo_base64 inválido' });
    if (bytes.length > TAMANHO_MAXIMO) {
      return res.status(413).json({ erro: 'O arquivo passa de 1 MB. Exporte um período menor.' });
    }

    const acesso = await acessoConta(pool, pessoaId, cartao_conta_id);
    // 404 também sem acesso: não revela que a conta existe
    if (!acesso) return res.status(404).json({ erro: 'Conta não encontrada' });
    if (acesso.conta.tipo === 'aplicacao' || acesso.conta.tipo === 'dinheiro') {
      return res.status(400).json({ erro: 'Por enquanto, só dá para importar extrato de conta corrente e fatura de cartão.' });
    }
    if (!acesso.conta.ativo) return res.status(400).json({ erro: 'Esta conta está desativada.' });
    if (acesso.conta.moeda !== 'BRL') {
      return res.status(400).json({ erro: `Por enquanto, só dá para importar extrato de conta em reais (esta opera em ${acesso.conta.moeda}).` });
    }

    let lido;
    try {
      lido = await lerExtratoArquivo(bytes, { senha: senha || null });
    } catch (err) {
      if (err instanceof FormatoNaoReconhecido) return res.status(400).json({ erro: err.message, codigo: 'formato_nao_reconhecido' });
      if (err instanceof PdfComSenha) return res.status(400).json({ erro: err.message, codigo: err.codigo });
      throw err;
    }

    // fatura vai para cartão de crédito; extrato, para conta corrente
    const ehFatura = FORMATOS_FATURA.includes(lido.formato);
    if (ehFatura && acesso.conta.tipo !== 'credito') {
      return res.status(400).json({ erro: 'Este arquivo é uma fatura de cartão. Escolha o cartão de crédito correspondente.', codigo: 'conta_incompativel' });
    }
    if (!ehFatura && acesso.conta.tipo !== 'debito') {
      return res.status(400).json({ erro: 'Este arquivo é um extrato de conta. Escolha a conta corrente correspondente.', codigo: 'conta_incompativel' });
    }

    // arquivo trocado? pergunta antes de gravar
    if (lido.titular && confirmar_titular !== true && acesso.conta.titular_id) {
      const { rows } = await pool.query('SELECT nome FROM pessoas WHERE id = $1', [acesso.conta.titular_id]);
      const nome: string = rows[0]?.nome ?? '';
      if (!nomeConfere(lido.titular, nome)) {
        return res.status(409).json({
          erro: `O nome no arquivo não parece ser o de ${nome.trim().split(/\s+/)[0]}, titular desta conta. Confira se escolheu a conta e o arquivo certos.`,
          codigo: 'titular_diferente',
          titulo: 'O arquivo é desta conta?',
        });
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const resumo = await importarExtrato(client, {
        pessoaId,
        cartaoContaId: cartao_conta_id,
        lido,
      });
      await client.query('COMMIT');
      res.status(201).json(resumo);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Lotes das contas que a pessoa importa (titular ou quem gerencia), com
// quantas linhas de cada lote ainda estão para revisar.
router.get('/', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const { rows } = await pool.query(
      `SELECT ie.id, ie.cartao_conta_id, cc.nome AS conta_nome, ie.formato, ie.nome_arquivo,
              ie.periodo_inicio::text AS periodo_inicio, ie.periodo_fim::text AS periodo_fim,
              ie.total_lidas, ie.total_novas, ie.total_ja_vistas, ie.total_ja_resolvidas,
              ie.total_saldos, ie.total_ilegiveis, ie.created_at,
              ie.fatura_vencimento::text AS fatura_vencimento, ie.fatura_total, cc.tipo AS conta_tipo,
              -- cada pendente conta só no lote que o trouxe: reenvios e arquivos que se
              -- sobrepõem não inflam a soma
              (SELECT count(*)::int
                 FROM movimentos_bancarios mb
                WHERE mb.primeira_importacao_id = ie.id
                  AND ${semDespesaSql('mb')} AND mb.receita_id IS NULL AND mb.motivo_sem_lancamento IS NULL AND mb.acerto_pagamento_id IS NULL AND mb.transferencia_id IS NULL
              ) AS pendentes
         FROM importacoes_extrato ie
         JOIN cartoes_contas cc ON cc.id = ie.cartao_conta_id
        WHERE cc.titular_id = $1
           OR EXISTS (SELECT 1 FROM cartao_conta_gestores g WHERE g.cartao_conta_id = cc.id AND g.pessoa_id = $1)
        ORDER BY ie.created_at DESC, ie.id DESC`,
      [pessoaId]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// Linhas de um lote para a revisão, com decisão, sugestões e candidatos.
router.get('/:id/movimentos', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const importacaoId = Number(req.params.id);
    if (!Number.isInteger(importacaoId)) return res.status(400).json({ erro: 'id inválido' });

    const filtro = (req.query.filtro ?? 'todos') as Filtro;
    if (!['todos', 'pendentes', 'resolvidos'].includes(filtro)) {
      return res.status(400).json({ erro: "filtro deve ser 'todos', 'pendentes' ou 'resolvidos'" });
    }

    const revisao = await listarMovimentos(pool, pessoaId, importacaoId, filtro, {
      estornoNasEntradas: clienteSuporta(req, 'estorno'),
      comPagamentoDeAcerto: clienteSuporta(req, 'pagamento-de-acerto'),
      comTransferencia: clienteSuporta(req, 'transferencia-entre-contas'),
      comConciliacaoMultipla: clienteSuporta(req, 'conciliacao-multipla'),
      comCarteira: clienteSuporta(req, 'carteira'),
    });
    if (!revisao) return res.status(404).json({ erro: 'Importação não encontrada' });
    res.json(revisao);
  } catch (err) {
    next(err);
  }
});

// Conferência no último dia com saldo que o arquivo deste lote informou.
router.get('/:id/conferencia-saldo', autenticar, async (req, res, next) => {
  try {
    const usuario = (req as any).usuario;
    const importacaoId = Number(req.params.id);
    if (!Number.isInteger(importacaoId)) return res.status(400).json({ erro: 'id inválido' });
    const lote = await lerLote(pool, usuario.id, importacaoId);
    if (!lote) return res.status(404).json({ erro: 'Importação não encontrada' });

    const semConferencia = (motivo: 'fatura' | 'arquivo_sem_saldo') =>
      res.json({ cartao_conta_id: lote.cartao_conta_id, conferencia: null, motivo });
    if (lote.conta_tipo === 'credito') return semConferencia('fatura');

    const { rows } = await pool.query(
      `SELECT s->>'data' AS data, (s->>'centavos')::bigint AS centavos
         FROM importacoes_extrato i, jsonb_array_elements(i.saldos) s
        WHERE i.id = $1 ORDER BY s->>'data'`,
      [importacaoId]
    );
    if (rows.length === 0) return semConferencia('arquivo_sem_saldo');

    // confere o último saldo do arquivo; o primeiro serve de ponto de partida
    const [primeiro, ultimo] = [rows[0], rows[rows.length - 1]].map((s) => ({ data: s.data as string, centavos: Number(s.centavos) }));
    const conferencia = await conferirSaldo(pool, lote.cartao_conta_id, ultimo, hojeNoFuso(usuario.fuso_horario), primeiro);
    res.json({ cartao_conta_id: lote.cartao_conta_id, conferencia, motivo: null });
  } catch (err) {
    next(err);
  }
});

// O que a exclusão do lote faria: linhas que saem e que ficam, e os lançamentos
// ligados às que saem, com os sugeridos para excluir junto.
router.get('/:id/exclusao', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const importacaoId = Number(req.params.id);
    if (!Number.isInteger(importacaoId)) return res.status(400).json({ erro: 'id inválido' });
    const previa = await previaDaExclusao(pool, pessoaId, importacaoId);
    if (!previa) return res.status(404).json({ erro: 'Importação não encontrada' });
    res.json(previa);
  } catch (err) {
    next(err);
  }
});

function listaDeIds(valor: unknown): number[] | null {
  if (valor === undefined || valor === null) return [];
  if (!Array.isArray(valor) || !valor.every((id) => Number.isInteger(id) && id > 0)) return null;
  return [...new Set(valor as number[])];
}

// Exclui o lote (importação na conta errada), com os lançamentos escolhidos.
router.delete('/:id', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const importacaoId = Number(req.params.id);
    if (!Number.isInteger(importacaoId)) return res.status(400).json({ erro: 'id inválido' });
    const compras = listaDeIds(req.body?.compras);
    const receitas = listaDeIds(req.body?.receitas);
    if (!compras || !receitas) return res.status(400).json({ erro: 'compras e receitas devem ser listas de ids' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const resultado = await excluirImportacao(client, pessoaId, importacaoId, { compras, receitas });
      if (!resultado) {
        await client.query('ROLLBACK');
        return res.status(404).json({ erro: 'Importação não encontrada' });
      }
      await client.query('COMMIT');
      res.json(resultado);
    } catch (err) {
      await client.query('ROLLBACK');
      if (err instanceof ErroExclusao) return res.status(err.status).json({ erro: err.message });
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

export default router;
