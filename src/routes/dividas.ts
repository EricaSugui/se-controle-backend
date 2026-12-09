import { Router } from 'express';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import { ErroIdempotencia, executarIdempotente, lerChave } from '../services/idempotencia';
import { calcularParcelas, ErroDivida } from '../services/calculoDivida';
import { ehNumeroValido } from '../utils/numero';
import { hojeNoFuso } from '../utils/fuso';
import { garantirCasaPessoal } from '../services/casaPessoal';
import { comprasEmAcerto, sincronizarJurosAgora } from '../services/jurosDeDivida';
import { desfazerAntecipacao, ErroAntecipacao, lerEntradaDaAntecipacao, preverAntecipacao, registrarAntecipacao } from '../services/antecipacaoDivida';

// Dívidas de parcelas iguais (consignado). Só do titular: a de outra pessoa responde 404.
// Plano: docs/planos/emprestimos-e-parcelamento-de-fatura.md (workspace).
const router = Router();

const DATA = /^\d{4}-\d{2}-\d{2}$/;

function lerEntrada(corpo: any) {
  const { descricao, tipo, principal, parcelas, valor_parcela, primeiro_vencimento, cartao_conta_id, casa_id, fatura_id, entrada, entrada_data } = corpo ?? {};
  if (!ehNumeroValido(principal) || !ehNumeroValido(valor_parcela)) throw new ErroDivida('principal e valor_parcela devem ser números');
  if (typeof primeiro_vencimento !== 'string' || !DATA.test(primeiro_vencimento)) throw new ErroDivida('primeiro_vencimento deve ser YYYY-MM-DD');
  const temEntrada = entrada !== undefined && entrada !== null;
  if (temEntrada && (!ehNumeroValido(entrada) || entrada <= 0)) throw new ErroDivida('entrada deve ser um número maior que zero');
  if (temEntrada && (typeof entrada_data !== 'string' || !DATA.test(entrada_data))) throw new ErroDivida('Informe entrada_data (YYYY-MM-DD) com a entrada');
  return {
    entrada: temEntrada ? (entrada as number) : null,
    entrada_data: temEntrada ? (entrada_data as string) : null,
    descricao: typeof descricao === 'string' ? descricao.trim() : '',
    tipo: tipo ?? 'consignado',
    principal,
    parcelas: parcelas as number,
    valor_parcela,
    primeiro_vencimento,
    cartao_conta_id: cartao_conta_id === undefined || cartao_conta_id === null ? null : Number(cartao_conta_id),
    casa_id: casa_id === undefined || casa_id === null ? null : Number(casa_id),
    fatura_id: fatura_id === undefined || fatura_id === null ? null : Number(fatura_id),
  };
}

/** A casa dos juros: uma casa de verdade (não o espaço pessoal), em reais, da qual a pessoa faz parte. */
async function validarCasaDosJuros(pessoaId: number, casaId: number): Promise<string | null> {
  if (!Number.isInteger(casaId) || casaId < 1) return 'casa_id inválido';
  const { rows } = await pool.query(
    `SELECT c.pessoal, c.moeda, c.ativo FROM casas c JOIN casa_pessoas cp ON cp.casa_id = c.id AND cp.pessoa_id = $2 WHERE c.id = $1`,
    [casaId, pessoaId]
  );
  if (rows.length === 0) return 'Casa não encontrada';
  if (rows[0].pessoal) return 'Os juros pessoais são o padrão: não escolha o espaço pessoal';
  if (rows[0].moeda && rows[0].moeda !== 'BRL') return 'A casa dos juros precisa ser em reais';
  if (rows[0].ativo === false) return 'A casa está desativada';
  return null;
}

/** A parcela vale como paga se a pessoa marcou, ou, sem marca, quando o vencimento já chegou. */
const PAGA = `COALESCE(p.paga_manual, p.vencimento <= $HOJE::date)`;

function consultaDeParcelas(posicaoHoje: number) {
  return PAGA.replace('$HOJE', `$${posicaoHoje}`);
}

const nota = (v: unknown) => Number(v);

async function lerDivida(id: number | string, pessoaId: number, hoje: string) {
  const { rows } = await pool.query('SELECT * FROM dividas WHERE id = $1 AND pessoa_id = $2', [id, pessoaId]);
  if (rows.length === 0) return null;
  const { rows: ps } = await pool.query(
    `SELECT p.numero, to_char(p.vencimento, 'YYYY-MM-DD') AS vencimento, p.valor, p.principal, p.juros,
            p.paga_manual, ${consultaDeParcelas(2)} AS paga
       FROM divida_parcelas p WHERE p.divida_id = $1 AND p.encerrada_por_id IS NULL ORDER BY p.vencimento, p.numero`,
    [id, hoje]
  );
  const { rows: ants } = await pool.query(
    `SELECT id, to_char(data, 'YYYY-MM-DD') AS data, valor_pago, total, principal_antes, principal_depois, juros, economia,
            novas_parcelas, novo_valor_parcela
       FROM divida_antecipacoes WHERE divida_id = $1 ORDER BY data, id`,
    [id]
  );
  const { rows: fat } = await pool.query('SELECT mes_referencia FROM faturas WHERE id = $1', [rows[0].fatura_id]);
  return resumir(rows[0], ps, ants, fat[0]?.mes_referencia ?? null);
}

function resumir(d: any, ps: any[], ants: any[], faturaMes: string | null = null) {
  const antecipacoes = ants.map((a) => ({
    id: a.id, data: a.data, valor_pago: nota(a.valor_pago), total: a.total, principal_antes: nota(a.principal_antes),
    principal_depois: nota(a.principal_depois), juros: nota(a.juros), economia: nota(a.economia),
    novas_parcelas: a.novas_parcelas, novo_valor_parcela: a.novo_valor_parcela === null ? null : nota(a.novo_valor_parcela),
  }));
  const parcelas = ps.map((p, i) => ({
    ordem: i + 1, numero: p.numero, vencimento: p.vencimento, valor: nota(p.valor), principal: nota(p.principal), juros: nota(p.juros),
    paga: p.paga === true, automatica: p.paga_manual === null,
  }));
  const abertas = parcelas.filter((p) => !p.paga);
  const centavos = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;
  return {
    id: d.id,
    tipo: d.tipo,
    descricao: d.descricao,
    moeda: d.moeda,
    cartao_conta_id: d.cartao_conta_id ?? null,
    casa_id: d.casa_id ?? null,
    fatura_id: d.fatura_id ?? null,
    fatura_mes_referencia: faturaMes,
    entrada: d.entrada === null || d.entrada === undefined ? null : nota(d.entrada),
    entrada_data: d.entrada_data ? (typeof d.entrada_data === 'string' ? d.entrada_data : d.entrada_data.toISOString().slice(0, 10)) : null,
    principal: nota(d.principal),
    quantidade_parcelas: d.parcelas,
    valor_parcela: nota(d.valor_parcela),
    primeiro_vencimento: typeof d.primeiro_vencimento === 'string' ? d.primeiro_vencimento : d.primeiro_vencimento.toISOString().slice(0, 10),
    // o juro previsto das parcelas que restam mais o já pago nas quitações
    juros_total: centavos([...parcelas.map((p) => p.juros), ...antecipacoes.map((a) => a.juros)]),
    quitada: abertas.length === 0,
    economia_total: centavos(antecipacoes.map((a) => a.economia)),
    antecipacoes,
    // quanto do que foi recebido ainda falta pagar (só o principal das parcelas em aberto)
    saldo_devedor: centavos(abertas.map((p) => p.principal)),
    parcelas_pagas: parcelas.length - abertas.length,
    proximo_vencimento: abertas[0]?.vencimento ?? null,
    parcelas,
  };
}

// o que a pessoa vai pagar de juros, sem gravar: para conferir antes de salvar
router.post('/previa', autenticar, async (req, res, next) => {
  try {
    const e = lerEntrada(req.body);
    const ps = calcularParcelas(e);
    const centavos = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;
    res.json({ juros_total: centavos(ps.map((p) => p.juros)), total_a_pagar: centavos(ps.map((p) => p.valor)), parcelas: ps });
  } catch (err) {
    if (err instanceof ErroDivida) return res.status(400).json({ erro: err.message });
    next(err);
  }
});

// quanto a pessoa paga de juros no ano (todas as dívidas): pagos até hoje e ainda por pagar
router.get('/resumo', autenticar, async (req, res, next) => {
  try {
    const usuario = (req as any).usuario;
    const hoje = hojeNoFuso(usuario.fuso_horario);
    const ano = req.query.ano === undefined ? Number(hoje.slice(0, 4)) : Number(req.query.ano);
    if (!Number.isInteger(ano) || ano < 2000 || ano > 2200) return res.status(400).json({ erro: 'ano inválido' });
    const { rows } = await pool.query(
      `SELECT COALESCE(SUM(p.juros), 0) AS total,
              COALESCE(SUM(p.juros) FILTER (WHERE ${consultaDeParcelas(3)}), 0) AS pagos
         FROM divida_parcelas p JOIN dividas d ON d.id = p.divida_id
        WHERE d.pessoa_id = $1 AND p.encerrada_por_id IS NULL AND EXTRACT(YEAR FROM p.vencimento) = $2`,
      [usuario.id, ano, hoje]
    );
    // o juro pago numa quitação conta no ano da quitação
    const { rows: quitacoes } = await pool.query(
      `SELECT COALESCE(SUM(a.juros), 0) AS juros FROM divida_antecipacoes a JOIN dividas d ON d.id = a.divida_id
        WHERE d.pessoa_id = $1 AND EXTRACT(YEAR FROM a.data) = $2`,
      [usuario.id, ano]
    );
    const total = nota(rows[0].total) + nota(quitacoes[0].juros);
    const pagos = nota(rows[0].pagos) + nota(quitacoes[0].juros);
    res.json({ ano, juros_do_ano: total, juros_pagos: pagos, juros_a_pagar: Math.round((total - pagos) * 100) / 100 });
  } catch (err) {
    next(err);
  }
});

router.get('/', autenticar, async (req, res, next) => {
  try {
    const usuario = (req as any).usuario;
    const hoje = hojeNoFuso(usuario.fuso_horario);
    const { rows } = await pool.query('SELECT id FROM dividas WHERE pessoa_id = $1 ORDER BY id', [usuario.id]);
    const lista = [];
    for (const r of rows) lista.push(await lerDivida(r.id, usuario.id, hoje));
    res.json(lista);
  } catch (err) {
    next(err);
  }
});

router.get('/:id', autenticar, async (req, res, next) => {
  try {
    const usuario = (req as any).usuario;
    const d = Number.isInteger(Number(req.params.id)) ? await lerDivida(req.params.id, usuario.id, hojeNoFuso(usuario.fuso_horario)) : null;
    if (!d) return res.status(404).json({ erro: 'Dívida não encontrada' });
    res.json(d);
  } catch (err) {
    next(err);
  }
});

router.post('/', autenticar, async (req, res, next) => {
  try {
    const usuario = (req as any).usuario;
    lerChave(req);
    const e = lerEntrada(req.body);
    if (!e.descricao || e.descricao.length > 120) return res.status(400).json({ erro: 'descricao é obrigatória (até 120 caracteres)' });
    if (!['consignado', 'banco', 'fatura', 'outro'].includes(e.tipo)) return res.status(400).json({ erro: 'tipo deve ser consignado, banco, fatura ou outro' });
    if (e.tipo === 'banco') {
      // o empréstimo do banco é debitado de uma conta sua; o consignado (em folha) não passa por conta
      if (e.cartao_conta_id === null || !Number.isInteger(e.cartao_conta_id)) return res.status(400).json({ erro: 'cartao_conta_id é obrigatório no empréstimo do banco' });
      const { rows: contas } = await pool.query("SELECT 1 FROM cartoes_contas WHERE id = $1 AND titular_id = $2 AND tipo IN ('debito', 'aplicacao')", [e.cartao_conta_id, usuario.id]);
      if (contas.length === 0) return res.status(400).json({ erro: 'Escolha uma conta sua (débito) para o empréstimo do banco' });
      if (e.casa_id !== null) {
        const erroCasa = await validarCasaDosJuros(usuario.id, e.casa_id);
        if (erroCasa) return res.status(400).json({ erro: erroCasa });
      }
    } else if (e.tipo === 'fatura') {
      // parcelamento de fatura: o cartão de crédito é seu e tem fechamento e vencimento (o juro vira despesa nele)
      if (e.cartao_conta_id === null || !Number.isInteger(e.cartao_conta_id)) return res.status(400).json({ erro: 'cartao_conta_id é obrigatório no parcelamento de fatura' });
      const { rows: cartoes } = await pool.query(
        "SELECT 1 FROM cartoes_contas WHERE id = $1 AND titular_id = $2 AND tipo = 'credito' AND dia_fechamento IS NOT NULL AND dia_vencimento IS NOT NULL",
        [e.cartao_conta_id, usuario.id]
      );
      if (cartoes.length === 0) return res.status(400).json({ erro: 'Escolha um cartão de crédito seu, com fechamento e vencimento configurados' });
      if (e.fatura_id !== null) {
        const { rows: faturas } = await pool.query('SELECT 1 FROM faturas WHERE id = $1 AND cartao_conta_id = $2', [e.fatura_id, e.cartao_conta_id]);
        if (faturas.length === 0) return res.status(400).json({ erro: 'Essa fatura não é do cartão escolhido' });
      }
      if (e.casa_id !== null) return res.status(400).json({ erro: 'Só o empréstimo do banco pode ter os juros numa casa' });
    } else {
      if (e.entrada !== null) return res.status(400).json({ erro: 'Só o parcelamento de fatura tem entrada' });
      e.cartao_conta_id = null;
      if (e.casa_id !== null) return res.status(400).json({ erro: 'Só o empréstimo do banco pode ter os juros numa casa' });
    }
    const ps = calcularParcelas(e);

    const r = await executarIdempotente(pool as any, req, usuario.id, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO dividas (pessoa_id, tipo, descricao, principal, parcelas, valor_parcela, primeiro_vencimento, cartao_conta_id, casa_id, fatura_id, entrada, entrada_data)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
        [usuario.id, e.tipo, e.descricao, e.principal, e.parcelas, e.valor_parcela, e.primeiro_vencimento, e.cartao_conta_id, e.casa_id, e.tipo === 'fatura' ? e.fatura_id : null, e.entrada, e.entrada_data]
      );
      for (const p of ps) {
        await client.query(
          `INSERT INTO divida_parcelas (divida_id, numero, vencimento, valor, principal, juros) VALUES ($1, $2, $3, $4, $5, $6)`,
          [rows[0].id, p.numero, p.vencimento, p.valor, p.principal, p.juros]
        );
      }
      return { status: 201, corpo: { id: rows[0].id } };
    });
    if (r.status >= 400) return res.status(r.status).json(r.corpo);
    await sincronizarJurosAgora(usuario.id, usuario.fuso_horario);
    const criada = await lerDivida((r.corpo as { id: number }).id, usuario.id, hojeNoFuso(usuario.fuso_horario));
    res.status(r.status).json(criada);
  } catch (err) {
    if (err instanceof ErroDivida) return res.status(400).json({ erro: err.message });
    if (err instanceof ErroIdempotencia) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

// marca ou desfaz uma parcela: paga true/false decide; null volta ao automático (paga no vencimento)
router.patch('/:id/parcelas/:numero', autenticar, async (req, res, next) => {
  try {
    const usuario = (req as any).usuario;
    const { paga } = req.body ?? {};
    if (paga !== true && paga !== false && paga !== null) return res.status(400).json({ erro: 'paga deve ser true, false ou null' });
    const { rowCount } = await pool.query(
      `UPDATE divida_parcelas p SET paga_manual = $3
         FROM dividas d
        WHERE p.divida_id = d.id AND d.id = $1 AND d.pessoa_id = $2 AND p.numero = $4 AND p.encerrada_por_id IS NULL`,
      [req.params.id, usuario.id, paga, req.params.numero]
    );
    if (!rowCount) return res.status(404).json({ erro: 'Parcela não encontrada' });
    await sincronizarJurosAgora(usuario.id, usuario.fuso_horario);
    res.json(await lerDivida(req.params.id, usuario.id, hojeNoFuso(usuario.fuso_horario)));
  } catch (err) {
    next(err);
  }
});

// muda a casa dos juros (ou volta para o espaço pessoal com casa_id nulo): leva as despesas de juros já lançadas
router.patch('/:id', autenticar, async (req, res, next) => {
  try {
    const usuario = (req as any).usuario;
    const { rows } = await pool.query('SELECT tipo FROM dividas WHERE id = $1 AND pessoa_id = $2', [req.params.id, usuario.id]);
    if (rows.length === 0) return res.status(404).json({ erro: 'Dívida não encontrada' });
    if (!req.body || !('casa_id' in req.body)) return res.status(400).json({ erro: 'Informe casa_id (ou null para juros pessoais)' });
    const casaId = req.body.casa_id === null ? null : Number(req.body.casa_id);
    if (casaId !== null) {
      if (rows[0].tipo !== 'banco') return res.status(400).json({ erro: 'Só o empréstimo do banco pode ter os juros numa casa' });
      const erroCasa = await validarCasaDosJuros(usuario.id, casaId);
      if (erroCasa) return res.status(400).json({ erro: erroCasa });
    }
    const { rows: jurosLancados } = await pool.query(
      `SELECT p.juros_compra_id AS id FROM divida_parcelas p JOIN dividas d ON d.id = p.divida_id WHERE d.id = $1 AND p.juros_compra_id IS NOT NULL
       UNION SELECT a.juros_compra_id FROM divida_antecipacoes a WHERE a.divida_id = $1 AND a.juros_compra_id IS NOT NULL`,
      [req.params.id]
    );
    const ids = jurosLancados.map((x) => x.id as number);
    if ((await comprasEmAcerto(pool, ids)).size > 0) {
      return res.status(409).json({ erro: 'Juros desta dívida já entraram num acerto confirmado: não dá para mudar a casa deles.' });
    }
    const destino = casaId ?? (await garantirCasaPessoal(pool, usuario.id));
    await pool.query('UPDATE dividas SET casa_id = $2 WHERE id = $1', [req.params.id, casaId]);
    if (ids.length > 0) await pool.query('UPDATE compras SET casa_id = $2 WHERE id = ANY($1::int[])', [ids, destino]);
    res.json(await lerDivida(req.params.id, usuario.id, hojeNoFuso(usuario.fuso_horario)));
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', autenticar, async (req, res, next) => {
  try {
    const usuario = (req as any).usuario;
    const { rows: jurosDaDivida } = await pool.query(
      `SELECT p.juros_compra_id AS id FROM divida_parcelas p JOIN dividas d ON d.id = p.divida_id WHERE d.id = $1 AND d.pessoa_id = $2 AND p.juros_compra_id IS NOT NULL
       UNION SELECT a.juros_compra_id FROM divida_antecipacoes a JOIN dividas d ON d.id = a.divida_id WHERE d.id = $1 AND d.pessoa_id = $2 AND a.juros_compra_id IS NOT NULL`,
      [req.params.id, usuario.id]
    );
    if ((await comprasEmAcerto(pool, jurosDaDivida.map((x) => x.id))).size > 0) {
      return res.status(409).json({ erro: 'Juros desta dívida já entraram num acerto confirmado da casa. Cancele essas despesas no acerto antes de apagar a dívida.' });
    }
    // as despesas de juros que a dívida gerou (das parcelas e das quitações) saem junto
    await pool.query(
      `DELETE FROM compras WHERE id IN (
         SELECT a.juros_compra_id FROM divida_antecipacoes a JOIN dividas d ON d.id = a.divida_id
          WHERE d.id = $1 AND d.pessoa_id = $2 AND a.juros_compra_id IS NOT NULL)`,
      [req.params.id, usuario.id]
    );
    await pool.query(
      `DELETE FROM compras WHERE id IN (
         SELECT p.juros_compra_id FROM divida_parcelas p JOIN dividas d ON d.id = p.divida_id
          WHERE d.id = $1 AND d.pessoa_id = $2 AND p.juros_compra_id IS NOT NULL)`,
      [req.params.id, usuario.id]
    );
    const { rowCount } = await pool.query('DELETE FROM dividas WHERE id = $1 AND pessoa_id = $2', [req.params.id, usuario.id]);
    if (!rowCount) return res.status(404).json({ erro: 'Dívida não encontrada' });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// quitação antecipada: o que faria (sem gravar), grava e desfaz
function lerIdDaDivida(req: any): number | null {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

router.post('/:id/antecipacoes/previa', autenticar, async (req, res, next) => {
  try {
    const usuario = (req as any).usuario;
    const id = lerIdDaDivida(req);
    if (!id) return res.status(404).json({ erro: 'Dívida não encontrada' });
    const e = lerEntradaDaAntecipacao(req.body, hojeNoFuso(usuario.fuso_horario));
    res.json(await preverAntecipacao(pool, usuario.id, id, e));
  } catch (err) {
    if (err instanceof ErroAntecipacao) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

router.post('/:id/antecipacoes', autenticar, async (req, res, next) => {
  try {
    const usuario = (req as any).usuario;
    const id = lerIdDaDivida(req);
    if (!id) return res.status(404).json({ erro: 'Dívida não encontrada' });
    lerChave(req);
    const hoje = hojeNoFuso(usuario.fuso_horario);
    const e = lerEntradaDaAntecipacao(req.body, hoje);
    const r = await executarIdempotente(pool as any, req, usuario.id, async (client) => {
      await registrarAntecipacao(client as any, usuario.id, id, e);
      return { status: 201, corpo: { id } };
    });
    if (r.status >= 400) return res.status(r.status).json(r.corpo);
    res.status(r.status).json(await lerDivida(id, usuario.id, hoje));
  } catch (err) {
    if (err instanceof ErroAntecipacao) return res.status(err.status).json({ erro: err.message });
    if (err instanceof ErroIdempotencia) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

router.delete('/:id/antecipacoes/:antecipacaoId', autenticar, async (req, res, next) => {
  try {
    const usuario = (req as any).usuario;
    const id = lerIdDaDivida(req);
    const antecipacaoId = Number(req.params.antecipacaoId);
    if (!id || !Number.isInteger(antecipacaoId)) return res.status(404).json({ erro: 'Quitação não encontrada' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await desfazerAntecipacao(client as any, usuario.id, id, antecipacaoId);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    await sincronizarJurosAgora(usuario.id, usuario.fuso_horario);
    res.json(await lerDivida(id, usuario.id, hojeNoFuso(usuario.fuso_horario)));
  } catch (err) {
    if (err instanceof ErroAntecipacao) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

export default router;
