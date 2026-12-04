// Estorno que abate o gasto: um lançamento negativo ligado à compra, que copia
// casa, categoria, pessoa e quem paga, e entra no mês (e na fatura) em que o
// dinheiro volta. Plano: se-controle-workspace,
// docs/planos/estorno-e-transferencias.md, seção 1.

import { dataParaCompetencia } from '../utils/competencia';
import { calcularDatasFatura, calcularMesReferenciaFatura } from '../utils/fatura';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export class ErroEstorno extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

/** Quanto já voltou de uma compra (positivo). Para usar com o alias `c` da compra. */
export const ESTORNADO_EXPR = `
  COALESCE((SELECT -sum(pe.valor) FROM compras e JOIN parcelas pe ON pe.compra_id = e.id
             WHERE e.estorno_de_id = c.id AND e.status = 'ativa'), 0)`;

export async function temEstornoAtivo(db: Db, compraId: number): Promise<boolean> {
  const { rows } = await db.query(`SELECT 1 FROM compras WHERE estorno_de_id = $1 AND status = 'ativa' LIMIT 1`, [compraId]);
  return rows.length > 0;
}

export async function estornosDaCompra(db: Db, compraId: number) {
  const { rows } = await db.query(
    `SELECT e.id, e.data::text AS data, e.competencia, e.cartao_conta_id, cc.nome AS cartao_conta_nome,
            (SELECT -sum(p.valor) FROM parcelas p WHERE p.compra_id = e.id) AS valor
       FROM compras e
       LEFT JOIN cartoes_contas cc ON cc.id = e.cartao_conta_id
      WHERE e.estorno_de_id = $1 AND e.status = 'ativa'
      ORDER BY e.data, e.id`,
    [compraId]
  );
  return rows.map((r) => ({ ...r, valor: Number(r.valor) }));
}

export type EntradaEstorno = {
  compraId: number;
  /** Quanto voltou, positivo, em centavos. */
  centavos: number;
  /** Dia em que o dinheiro voltou. */
  data: string;
  /** Onde voltou; omitido = o mesmo cartão ou conta da compra. */
  cartaoContaId?: number | null;
  /** Fatura importada em que o crédito apareceu: manda no mês, acima do fechamento. */
  faturaVencimento?: string | null;
};

const reais = (centavos: number) => (centavos / 100).toFixed(2).replace('.', ',');

async function faturaDoEstorno(db: Db, contaId: number, cartao: any, data: string, vencimento: string | null): Promise<number> {
  if (vencimento) {
    const { rows } = await db.query(
      `SELECT id FROM faturas WHERE cartao_conta_id = $1 AND date_trunc('month', data_vencimento) = date_trunc('month', $2::date)
        ORDER BY abs(data_vencimento - $2::date) LIMIT 1`,
      [contaId, vencimento]
    );
    if (rows.length > 0) return rows[0].id;
  }
  if (cartao.dia_fechamento === null || cartao.dia_vencimento === null) {
    throw new ErroEstorno(400, 'Cartão de crédito sem dia_fechamento/dia_vencimento configurado');
  }
  const mes = vencimento
    ? dataParaCompetencia(vencimento)
    : calcularMesReferenciaFatura(data, cartao.dia_fechamento, cartao.dia_vencimento);
  const datas = calcularDatasFatura(mes, cartao.dia_fechamento, cartao.dia_vencimento);
  await db.query(
    `INSERT INTO faturas (cartao_conta_id, mes_referencia, data_fechamento, data_vencimento)
     VALUES ($1, $2, $3, $4) ON CONFLICT (cartao_conta_id, mes_referencia) DO NOTHING`,
    [contaId, mes, datas.data_fechamento, datas.data_vencimento]
  );
  const { rows } = await db.query('SELECT id FROM faturas WHERE cartao_conta_id = $1 AND mes_referencia = $2', [contaId, mes]);
  return rows[0].id;
}

/**
 * O estorno precisa dividir como a compra dividiu. Sem rateio próprio, a compra
 * usa o combinado do mês dela; o estorno cai em outro mês, então o combinado
 * daquele mês é gravado nele.
 */
async function copiarQuemPaga(db: Db, original: any, estornoId: number): Promise<void> {
  const proprios = await db.query(
    `INSERT INTO compra_pagadores (compra_id, pessoa_id, percentual)
     SELECT $2, pessoa_id, percentual FROM compra_pagadores WHERE compra_id = $1 ORDER BY id RETURNING id`,
    [original.id, estornoId]
  );
  if (proprios.rows.length > 0 || original.usa_custeio === false) return;
  await db.query(
    `INSERT INTO compra_pagadores (compra_id, pessoa_id, percentual)
     SELECT $3, pessoa_id, percentual FROM percentuais_custeio WHERE casa_id = $1 AND competencia = $2 ORDER BY id`,
    [original.casa_id, original.competencia, estornoId]
  );
}

/** Cria o estorno. Chamar dentro de uma transação: trava a compra original. */
export async function registrarEstorno(db: Db, pessoaId: number, entrada: EntradaEstorno) {
  if (!Number.isInteger(entrada.centavos) || entrada.centavos <= 0) {
    throw new ErroEstorno(400, 'O valor do estorno deve ser maior que zero');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(entrada.data) || Number.isNaN(Date.parse(`${entrada.data}T00:00:00Z`))) {
    throw new ErroEstorno(400, 'data inválida (AAAA-MM-DD)');
  }

  const { rows } = await db.query(
    `SELECT c.id, c.casa_id, c.pessoa_id, c.categoria_id, c.descricao, c.cartao_conta_id, c.forma_pagamento_id,
            c.competencia, c.acerto_eixo, c.status, c.estorno_de_id, c.moeda_original, c.lancado_por_id,
            ca.usa_custeio, cp.papel
       FROM compras c
       JOIN casas ca ON ca.id = c.casa_id
       JOIN casa_pessoas cp ON cp.casa_id = c.casa_id AND cp.pessoa_id = $2
      WHERE c.id = $1
        FOR UPDATE OF c`,
    [entrada.compraId, pessoaId]
  );
  const original = rows[0];
  if (!original) throw new ErroEstorno(404, 'Compra não encontrada');
  if (original.lancado_por_id !== pessoaId && original.papel !== 'admin') {
    throw new ErroEstorno(403, 'Só quem lançou a despesa ou administra a casa registra o estorno dela');
  }
  if (original.status !== 'ativa') throw new ErroEstorno(409, 'A despesa está cancelada');
  if (original.estorno_de_id !== null) throw new ErroEstorno(400, 'Um estorno não pode ser estornado');
  if (original.moeda_original) throw new ErroEstorno(400, 'Por enquanto, não dá para estornar despesa em outra moeda');

  const { rows: somas } = await db.query(
    `SELECT COALESCE((SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id), 0) AS total, ${ESTORNADO_EXPR} AS estornado
       FROM compras c WHERE c.id = $1`,
    [original.id]
  );
  const resta = Math.round(Number(somas[0].total) * 100) - Math.round(Number(somas[0].estornado) * 100);
  if (entrada.centavos > resta) {
    throw new ErroEstorno(409, resta > 0 ? `O estorno passa do que resta da despesa (${reais(resta)})` : 'A despesa já foi estornada por inteiro');
  }

  const contaId: number | null = entrada.cartaoContaId === undefined ? original.cartao_conta_id : entrada.cartaoContaId;
  let cartao: any = null;
  if (contaId !== null) {
    const { rows: contas } = await db.query('SELECT tipo, dia_fechamento, dia_vencimento FROM cartoes_contas WHERE id = $1', [contaId]);
    if (contas.length === 0) throw new ErroEstorno(400, 'Cartão/conta não encontrado');
    cartao = contas[0];
  }
  const noCartao = cartao?.tipo === 'credito';
  const faturaId = noCartao ? await faturaDoEstorno(db, contaId as number, cartao, entrada.data, entrada.faturaVencimento ?? null) : null;

  const descricao = `Estorno: ${original.descricao ?? 'despesa'}`.slice(0, 255);
  const { rows: novas } = await db.query(
    `INSERT INTO compras
       (casa_id, pessoa_id, lancado_por_id, categoria_id, descricao, cartao_conta_id, forma_pagamento_id,
        data, competencia, total_parcelas, acerto_eixo, estorno_de_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, $10, $11) RETURNING *`,
    [
      original.casa_id, original.pessoa_id, pessoaId, original.categoria_id, descricao, contaId,
      // a forma de pagamento só vale no mesmo meio
      contaId === original.cartao_conta_id ? original.forma_pagamento_id : null,
      entrada.data, dataParaCompetencia(entrada.data), original.acerto_eixo, original.id,
    ]
  );
  const estorno = novas[0];
  const valor = (-entrada.centavos / 100).toFixed(2);
  await db.query(
    `INSERT INTO parcelas (compra_id, numero_parcela, valor, fatura_id, data_propria) VALUES ($1, 1, $2, $3, $4)`,
    [estorno.id, valor, faturaId, noCartao ? null : entrada.data]
  );
  await copiarQuemPaga(db, original, estorno.id);
  return { ...estorno, valor_parcela: Number(valor) };
}

