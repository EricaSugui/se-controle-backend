// Decisão sobre uma linha do extrato (P4a, plano seção 7): vincular a uma
// compra ou receita, ou marcar "não é gasto nem receita" com o motivo.
// "Criar despesa" no front é POST /compras seguido deste PUT com compra_id.

import { Router } from 'express';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import {
  comprasParaEstorno, desfazerDecisao, despesasParaVincular, ErroDecisao, faturasParaLinha, ligarDespesaALinha, ligarFaturaPaga, opcoesDeTransferencia, registrarDecisao,
  soltarDaTransferencia, soltarDespesaDaLinha, sugerirPorSoma,
} from '../services/extrato/revisao';

const router = Router();

function lerId(valor: string): number | null {
  const id = Number(valor);
  return Number.isInteger(id) && id > 0 ? id : null;
}

router.put('/:id/decisao', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const id = lerId(req.params.id);
    if (!id) return res.status(400).json({ erro: 'id inválido' });

    const corpo = req.body ?? {};
    const informados = ['compra_id', 'receita_id', 'motivo', 'estorno_de', 'estorno_a_identificar', 'acerto_pagamento_id', 'acerto_novo', 'transferencia_id', 'transferencia_nova', 'transferencia_par', 'transferencia_manual', 'repasse_pessoa'].filter((campo) => corpo[campo] !== undefined && corpo[campo] !== null);
    if (informados.length !== 1) {
      return res.status(400).json({ erro: 'Informe exatamente um entre compra_id, receita_id, estorno_de, estorno_a_identificar, acerto_pagamento_id, acerto_novo, transferencia_id, transferencia_nova, transferencia_par, transferencia_manual, repasse_pessoa e motivo' });
    }

    const entrada =
      informados[0] === 'repasse_pessoa'
        ? { repasse_pessoa: corpo.repasse_pessoa }
        : informados[0] === 'transferencia_manual'
        ? { transferencia_manual: corpo.transferencia_manual }
        : informados[0] === 'transferencia_par'
        ? { transferencia_par: corpo.transferencia_par }
        : informados[0] === 'transferencia_id'
        ? { transferencia_id: corpo.transferencia_id }
        : informados[0] === 'transferencia_nova'
        ? { transferencia_nova: corpo.transferencia_nova }
        : informados[0] === 'acerto_pagamento_id'
        ? { acerto_pagamento_id: corpo.acerto_pagamento_id }
        : informados[0] === 'acerto_novo'
        ? { acerto_novo: corpo.acerto_novo }
        : informados[0] === 'estorno_de'
        ? { estorno_de: corpo.estorno_de }
        : informados[0] === 'estorno_a_identificar'
        ? { estorno_a_identificar: corpo.estorno_a_identificar }
        : informados[0] === 'compra_id'
        ? { compra_id: corpo.compra_id, parcela: corpo.parcela ?? null }
        : informados[0] === 'receita_id'
          ? { receita_id: corpo.receita_id }
          : corpo.motivo === 'divida'
            ? { motivo: 'divida' as const, divida_id: corpo.divida_id, parcela: corpo.parcela ?? null, antecipacao_id: corpo.antecipacao_id ?? null, entrada: corpo.entrada === true, nota: corpo.nota }
            : { motivo: corpo.motivo, nota: corpo.nota, ...(corpo.fatura_id !== undefined ? { fatura_id: corpo.fatura_id } : {}) };

    // transação: o vínculo e a confirmação do valor (compra em outra moeda)
    // entram juntos ou nenhum
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { avisos } = await registrarDecisao(client, pessoaId, id, entrada);
      await client.query('COMMIT');
      res.json({ id, avisos });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    if (err instanceof ErroDecisao) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

// Várias despesas para uma linha de saída (P6). O primeiro vínculo também pode vir
// por aqui; PUT /:id/decisao com compra_id continua trocando a decisão inteira.
router.post('/:id/vinculos', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const id = lerId(req.params.id);
    if (!id) return res.status(400).json({ erro: 'id inválido' });
    const { compra_id, parcela } = req.body ?? {};
    if (!Number.isInteger(compra_id)) return res.status(400).json({ erro: 'compra_id inválido' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const resultado = await ligarDespesaALinha(client, pessoaId, id, { compra_id, parcela: parcela ?? null });
      await client.query('COMMIT');
      res.json(resultado);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    if (err instanceof ErroDecisao) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

// Solta uma despesa da linha, sem apagá-la; soltar a última devolve a linha a pendente.
router.delete('/:id/vinculos/:compraId', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const id = lerId(req.params.id);
    const compraId = lerId(req.params.compraId);
    if (!id || !compraId) return res.status(400).json({ erro: 'id inválido' });
    const parcela = req.query.parcela === undefined ? null : lerId(String(req.query.parcela));
    if (req.query.parcela !== undefined && !parcela) return res.status(400).json({ erro: 'parcela inválida' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const resultado = await soltarDespesaDaLinha(client, pessoaId, id, compraId, parcela);
      await client.query('COMMIT');
      res.json(resultado);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    if (err instanceof ErroDecisao) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

// Despesas das casas da pessoa que ainda podem explicar parte desta linha de saída.
router.get('/:id/despesas-para-vincular', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const id = lerId(req.params.id);
    if (!id) return res.status(400).json({ erro: 'id inválido' });
    const busca = typeof req.query.busca === 'string' && req.query.busca.trim() ? req.query.busca.trim().slice(0, 100) : null;
    res.json(await despesasParaVincular(pool, pessoaId, id, busca));
  } catch (err) {
    if (err instanceof ErroDecisao) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

// Pares e trios de despesas sem vínculo que, somados, fecham o que falta na linha.
router.get('/:id/combinacoes-por-soma', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const id = lerId(req.params.id);
    if (!id) return res.status(400).json({ erro: 'id inválido' });
    res.json(await sugerirPorSoma(pool, pessoaId, id));
  } catch (err) {
    if (err instanceof ErroDecisao) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

router.get('/:id/compras-para-estorno', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const id = lerId(req.params.id);
    if (!id) return res.status(400).json({ erro: 'id inválido' });
    const busca = typeof req.query.busca === 'string' && req.query.busca.trim() ? req.query.busca.trim().slice(0, 100) : null;
    res.json(await comprasParaEstorno(pool, pessoaId, id, busca));
  } catch (err) {
    if (err instanceof ErroDecisao) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

router.get('/:id/opcoes-de-transferencia', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const id = lerId(req.params.id);
    if (!id) return res.status(400).json({ erro: 'id inválido' });
    res.json(await opcoesDeTransferencia(pool, pessoaId, id));
  } catch (err) {
    if (err instanceof ErroDecisao) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

// Pagamento de fatura: as faturas que a saída pode ter pago (para escolher à mão)
router.get('/:id/faturas-candidatas', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const id = lerId(req.params.id);
    if (!id) return res.status(400).json({ erro: 'id inválido' });
    res.json(await faturasParaLinha(pool, pessoaId, id));
  } catch (err) {
    if (err instanceof ErroDecisao) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

// liga (ou, com fatura_id null, solta) a fatura de uma saída já marcada como pagamento de fatura
router.put('/:id/fatura', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const id = lerId(req.params.id);
    if (!id) return res.status(400).json({ erro: 'id inválido' });
    const faturaId = req.body?.fatura_id;
    if (faturaId === undefined) return res.status(400).json({ erro: 'Informe fatura_id (ou null para soltar)' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { avisos } = await ligarFaturaPaga(client, pessoaId, id, faturaId);
      await client.query('COMMIT');
      res.json({ id, fatura_id: faturaId, avisos });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    if (err instanceof ErroDecisao) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

// solta só esta linha; a outra ponta e a transferência ficam
router.delete('/:id/transferencia', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const id = lerId(req.params.id);
    if (!id) return res.status(400).json({ erro: 'id inválido' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await soltarDaTransferencia(client, pessoaId, id);
      await client.query('COMMIT');
      res.status(204).send();
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    if (err instanceof ErroDecisao) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

router.delete('/:id/decisao', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const id = lerId(req.params.id);
    if (!id) return res.status(400).json({ erro: 'id inválido' });
    await desfazerDecisao(pool, pessoaId, id);
    res.status(204).send();
  } catch (err) {
    if (err instanceof ErroDecisao) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

export default router;
