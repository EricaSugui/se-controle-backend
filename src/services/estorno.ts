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

/** A compra `alias` é um estorno (ligado a uma compra ou ainda a identificar)? */
export const ehEstornoSql = (alias = 'c') => `(${alias}.estorno_de_id IS NOT NULL OR ${alias}.estorno_a_identificar)`;

/** Quantas parcelas da compra `c` a loja deixou de cobrar e foram retiradas. */
export const PARCELAS_CANCELADAS_EXPR = `COALESCE(jsonb_array_length(c.parcelas_canceladas_detalhe), 0)`;

export async function temEstornoAtivo(db: Db, compraId: number): Promise<boolean> {
  const { rows } = await db.query(`SELECT 1 FROM compras WHERE estorno_de_id = $1 AND status = 'ativa' LIMIT 1`, [compraId]);
  return rows.length > 0;
}

// `pessoaId`: quem consulta; a carteira de outra pessoa aparece com o nome dela
export async function estornosDaCompra(db: Db, compraId: number, pessoaId: number | null = null) {
  const { rows } = await db.query(
    `SELECT e.id, e.data::text AS data, e.competencia, e.cartao_conta_id,
            CASE WHEN cc.tipo = 'dinheiro' AND cc.titular_id IS DISTINCT FROM $2
                 THEN 'Carteira de ' || (SELECT dono.nome FROM pessoas dono WHERE dono.id = cc.titular_id)
                 ELSE cc.nome END AS cartao_conta_nome,
            (SELECT -sum(p.valor) FROM parcelas p WHERE p.compra_id = e.id) AS valor
       FROM compras e
       LEFT JOIN cartoes_contas cc ON cc.id = e.cartao_conta_id
      WHERE e.estorno_de_id = $1 AND e.status = 'ativa'
      ORDER BY e.data, e.id`,
    [compraId, pessoaId]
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

function conferirValorEData(centavos: number, data: string) {
  if (!Number.isInteger(centavos) || centavos <= 0) {
    throw new ErroEstorno(400, 'O valor do estorno deve ser maior que zero');
  }
  conferirData(data);
}

function conferirData(data: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data) || Number.isNaN(Date.parse(`${data}T00:00:00Z`))) {
    throw new ErroEstorno(400, 'data inválida (AAAA-MM-DD)');
  }
}

/** A compra, travada, se a pessoa pode mexer nela: quem lançou ou administra a casa. */
async function travarCompra(db: Db, pessoaId: number, compraId: number) {
  const { rows } = await db.query(
    `SELECT c.id, c.casa_id, c.pessoa_id, c.categoria_id, c.descricao, c.cartao_conta_id, c.forma_pagamento_id,
            c.data::text AS data, c.competencia, c.acerto_eixo, c.status, c.total_parcelas, c.moeda_original,
            c.lancado_por_id, c.estorno_de_id, c.estorno_a_identificar, c.estorno_de_parcelas,
            c.parcelas_canceladas_detalhe, ${ehEstornoSql()} AS eh_estorno,
            ca.usa_custeio, ca.moeda AS casa_moeda, cp.papel,
            EXISTS (SELECT 1 FROM acerto_despesas a WHERE a.origem_id = c.id AND a.contada) AS em_acerto
       FROM compras c
       JOIN casas ca ON ca.id = c.casa_id
       JOIN casa_pessoas cp ON cp.casa_id = c.casa_id AND cp.pessoa_id = $2
      WHERE c.id = $1
        FOR UPDATE OF c`,
    [compraId, pessoaId]
  );
  const compra = rows[0];
  if (!compra) throw new ErroEstorno(404, 'Compra não encontrada');
  if (compra.lancado_por_id !== pessoaId && compra.papel !== 'admin') {
    throw new ErroEstorno(403, 'Só quem lançou a despesa ou administra a casa mexe nos estornos dela');
  }
  if (compra.status !== 'ativa') throw new ErroEstorno(409, 'A despesa está cancelada');
  return compra;
}

/** Total das parcelas e quanto já voltou, em centavos. */
async function somasDaCompra(db: Db, compraId: number): Promise<{ total: number; estornado: number }> {
  const { rows } = await db.query(
    `SELECT COALESCE((SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id), 0) AS total, ${ESTORNADO_EXPR} AS estornado
       FROM compras c WHERE c.id = $1`,
    [compraId]
  );
  return { total: Math.round(Number(rows[0].total) * 100), estornado: Math.round(Number(rows[0].estornado) * 100) };
}

/** A compra pode receber um estorno deste valor? */
async function originalQueComporta(db: Db, pessoaId: number, compraId: number, centavos: number) {
  const original = await travarCompra(db, pessoaId, compraId);
  if (original.eh_estorno) throw new ErroEstorno(400, 'Um estorno não pode ser estornado');
  if (original.moeda_original) throw new ErroEstorno(400, 'Por enquanto, não dá para estornar despesa em outra moeda');
  const { total, estornado } = await somasDaCompra(db, original.id);
  const resta = total - estornado;
  if (centavos > resta) {
    throw new ErroEstorno(409, resta > 0 ? `O estorno passa do que resta da despesa (${reais(resta)})` : 'A despesa já foi estornada por inteiro');
  }
  return original;
}

/** Onde a parcela negativa entra: na fatura (cartão de crédito) ou na própria data. */
async function destinoDaParcela(db: Db, contaId: number | null, data: string, faturaVencimento: string | null) {
  if (contaId === null) return { faturaId: null, dataPropria: data };
  const { rows } = await db.query('SELECT tipo, dia_fechamento, dia_vencimento FROM cartoes_contas WHERE id = $1', [contaId]);
  if (rows.length === 0) throw new ErroEstorno(400, 'Cartão/conta não encontrado');
  if (rows[0].tipo !== 'credito') return { faturaId: null, dataPropria: data };
  return { faturaId: await faturaDoEstorno(db, contaId, rows[0], data, faturaVencimento), dataPropria: null };
}

type NovoEstorno = {
  casaId: number;
  pessoaId: number;
  lancadoPorId: number;
  categoriaId: number;
  descricao: string;
  contaId: number | null;
  formaPagamentoId: number | null;
  data: string;
  acertoEixo: string | null;
  estornoDeId: number | null;
  aIdentificar?: boolean;
  deParcelas?: boolean;
  parcelas: { centavos: number; faturaId: number | null; dataPropria: string | null }[];
};

/** Grava a compra negativa e as parcelas dela. */
async function inserirEstorno(db: Db, n: NovoEstorno) {
  const { rows } = await db.query(
    `INSERT INTO compras
       (casa_id, pessoa_id, lancado_por_id, categoria_id, descricao, cartao_conta_id, forma_pagamento_id,
        data, competencia, total_parcelas, acerto_eixo, estorno_de_id, estorno_a_identificar, estorno_de_parcelas)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *`,
    [
      n.casaId, n.pessoaId, n.lancadoPorId, n.categoriaId, n.descricao.slice(0, 255), n.contaId, n.formaPagamentoId,
      n.data, dataParaCompetencia(n.data), n.parcelas.length, n.acertoEixo, n.estornoDeId,
      n.aIdentificar ?? false, n.deParcelas ?? false,
    ]
  );
  const estorno = rows[0];
  for (const [i, p] of n.parcelas.entries()) {
    await db.query(
      'INSERT INTO parcelas (compra_id, numero_parcela, valor, fatura_id, data_propria) VALUES ($1, $2, $3, $4, $5)',
      [estorno.id, i + 1, (-p.centavos / 100).toFixed(2), p.faturaId, p.dataPropria]
    );
  }
  return { ...estorno, valor_parcela: -n.parcelas[0].centavos / 100 };
}

/** Cria o estorno. Chamar dentro de uma transação: trava a compra original. */
export async function registrarEstorno(db: Db, pessoaId: number, entrada: EntradaEstorno) {
  conferirValorEData(entrada.centavos, entrada.data);
  const original = await originalQueComporta(db, pessoaId, entrada.compraId, entrada.centavos);
  const contaId: number | null = entrada.cartaoContaId === undefined ? original.cartao_conta_id : entrada.cartaoContaId;
  const destino = await destinoDaParcela(db, contaId, entrada.data, entrada.faturaVencimento ?? null);
  const estorno = await inserirEstorno(db, {
    casaId: original.casa_id,
    pessoaId: original.pessoa_id,
    lancadoPorId: pessoaId,
    categoriaId: original.categoria_id,
    descricao: `Estorno: ${original.descricao ?? 'despesa'}`,
    contaId,
    // a forma de pagamento só vale no mesmo meio
    formaPagamentoId: contaId === original.cartao_conta_id ? original.forma_pagamento_id : null,
    data: entrada.data,
    acertoEixo: original.acerto_eixo,
    estornoDeId: original.id,
    parcelas: [{ centavos: entrada.centavos, ...destino }],
  });
  await copiarQuemPaga(db, original, estorno.id);
  return estorno;
}

export type EntradaAIdentificar = {
  casaId: number;
  categoriaId: number;
  centavos: number;
  data: string;
  cartaoContaId: number | null;
  faturaVencimento?: string | null;
  /** O que o banco diz da linha, para a pessoa reconhecer depois. */
  titulo: string;
};

/**
 * "Já lancei, mas não sei qual": o dinheiro voltou e abate na casa e categoria
 * escolhidas, dividido pelo combinado do mês, até ser ligado a uma compra.
 */
export async function registrarEstornoAIdentificar(db: Db, pessoaId: number, entrada: EntradaAIdentificar) {
  conferirValorEData(entrada.centavos, entrada.data);
  const { rows: casas } = await db.query(
    `SELECT ca.moeda FROM casas ca JOIN casa_pessoas cp ON cp.casa_id = ca.id AND cp.pessoa_id = $2 WHERE ca.id = $1`,
    [entrada.casaId, pessoaId]
  );
  if (casas.length === 0) throw new ErroEstorno(404, 'Casa não encontrada');
  const { rows: categorias } = await db.query('SELECT 1 FROM categorias WHERE id = $1', [entrada.categoriaId]);
  if (categorias.length === 0) throw new ErroEstorno(400, 'Categoria não encontrada');
  const destino = await destinoDaParcela(db, entrada.cartaoContaId, entrada.data, entrada.faturaVencimento ?? null);
  return inserirEstorno(db, {
    casaId: entrada.casaId,
    pessoaId,
    lancadoPorId: pessoaId,
    categoriaId: entrada.categoriaId,
    descricao: `Estorno a identificar: ${entrada.titulo}`,
    contaId: entrada.cartaoContaId,
    formaPagamentoId: null,
    data: entrada.data,
    acertoEixo: null,
    estornoDeId: null,
    aIdentificar: true,
    parcelas: [{ centavos: entrada.centavos, ...destino }],
  });
}

/**
 * Descobriu-se qual é a compra: o estorno passa a ser dela e herda casa,
 * categoria, pessoa e quem paga. Data, conta e valor ficam. Chamar em transação.
 */
export async function identificarEstorno(db: Db, pessoaId: number, estornoId: number, compraId: number) {
  const estorno = await travarCompra(db, pessoaId, estornoId);
  if (!estorno.estorno_a_identificar) throw new ErroEstorno(409, 'Este lançamento não é um estorno a identificar');
  const { total } = await somasDaCompra(db, estorno.id);
  const original = await originalQueComporta(db, pessoaId, compraId, -total);
  if (original.casa_moeda !== estorno.casa_moeda) throw new ErroEstorno(400, 'A despesa é de uma casa em outra moeda');

  const mudaDeCasa = original.casa_id !== estorno.casa_id;
  if (mudaDeCasa) {
    if (estorno.em_acerto) {
      throw new ErroEstorno(409, 'O estorno já entrou num acerto desta casa; só dá para ligar a uma despesa da mesma casa');
    }
    const { rows } = await db.query('SELECT 1 FROM comprovantes WHERE compra_id = $1 LIMIT 1', [estorno.id]);
    if (rows.length > 0) throw new ErroEstorno(409, 'O estorno tem comprovante nesta casa; tire o comprovante antes de ligar a outra');
  }

  const descricao = `Estorno: ${original.descricao ?? 'despesa'}`.slice(0, 255);
  await db.query(
    'UPDATE compras SET estorno_de_id = $2, estorno_a_identificar = false, categoria_id = $3, descricao = $4 WHERE id = $1',
    [estorno.id, original.id, original.categoria_id, descricao]
  );
  // já acertado: a divisão que entrou no acerto não muda
  if (!estorno.em_acerto) {
    const mesmoMeio = estorno.cartao_conta_id === original.cartao_conta_id;
    await db.query('UPDATE compras SET casa_id = $2, pessoa_id = $3, acerto_eixo = $4, forma_pagamento_id = $5 WHERE id = $1', [
      estorno.id, original.casa_id, original.pessoa_id, original.acerto_eixo, mesmoMeio ? original.forma_pagamento_id : null,
    ]);
    await db.query('DELETE FROM compra_pagadores WHERE compra_id = $1', [estorno.id]);
    await copiarQuemPaga(db, original, estorno.id);
  }
}

/**
 * A loja parou de cobrar a partir da parcela `aPartirDe`. Compra que ainda não
 * entrou em acerto: as parcelas saem (e voltam no desfazer). Já acertada: ela
 * não muda; nasce um estorno com um valor negativo na fatura ou data de cada
 * parcela, para as faturas futuras zerarem. Chamar em transação.
 */
export async function cancelarParcelas(db: Db, pessoaId: number, entrada: { compraId: number; aPartirDe: number; data: string }) {
  conferirData(entrada.data);
  const compra = await travarCompra(db, pessoaId, entrada.compraId);
  if (compra.eh_estorno) throw new ErroEstorno(400, 'Um estorno não tem parcelas a cancelar');
  if (compra.total_parcelas < 2) throw new ErroEstorno(400, 'A despesa não é parcelada');
  if (compra.parcelas_canceladas_detalhe) throw new ErroEstorno(409, 'Já há parcelas canceladas; desfaça antes de cancelar de novo');
  const { rows: jaFeito } = await db.query(
    `SELECT 1 FROM compras WHERE estorno_de_id = $1 AND estorno_de_parcelas AND status = 'ativa' LIMIT 1`,
    [compra.id]
  );
  if (jaFeito.length > 0) throw new ErroEstorno(409, 'As parcelas desta despesa já foram canceladas; exclua aquele estorno para refazer');
  if (!Number.isInteger(entrada.aPartirDe) || entrada.aPartirDe < 2 || entrada.aPartirDe > compra.total_parcelas) {
    throw new ErroEstorno(400, `Escolha da parcela 2 à ${compra.total_parcelas}; se nada será cobrado, exclua a despesa`);
  }
  const { rows: noBanco } = await db.query(
    'SELECT compra_parcela FROM movimento_compras WHERE compra_id = $1 AND compra_parcela >= $2 ORDER BY compra_parcela DESC LIMIT 1',
    [compra.id, entrada.aPartirDe]
  );
  if (noBanco.length > 0) {
    throw new ErroEstorno(409, `A parcela ${noBanco[0].compra_parcela} já veio no extrato; cancele a partir de uma posterior`);
  }

  const { rows: saem } = await db.query(
    `SELECT numero_parcela, valor::text AS valor, fatura_id, data_propria::text AS data_propria
       FROM parcelas WHERE compra_id = $1 AND numero_parcela >= $2 ORDER BY numero_parcela`,
    [compra.id, entrada.aPartirDe]
  );
  const centavos = saem.map((p) => Math.round(Number(p.valor) * 100));
  const soma = centavos.reduce((a, b) => a + b, 0);
  const { total, estornado } = await somasDaCompra(db, compra.id);
  if (soma > total - estornado) {
    throw new ErroEstorno(409, 'O que já foi estornado, somado às parcelas canceladas, passa do valor da despesa');
  }

  if (!compra.em_acerto) {
    await db.query('UPDATE compras SET parcelas_canceladas_detalhe = $2, total_parcelas = $3 WHERE id = $1', [
      compra.id, JSON.stringify(saem), entrada.aPartirDe - 1,
    ]);
    await db.query('DELETE FROM parcelas WHERE compra_id = $1 AND numero_parcela >= $2', [compra.id, entrada.aPartirDe]);
    return { modo: 'removidas' as const, quantidade: saem.length, estorno_id: null };
  }

  const estorno = await inserirEstorno(db, {
    casaId: compra.casa_id,
    pessoaId: compra.pessoa_id,
    lancadoPorId: pessoaId,
    categoriaId: compra.categoria_id,
    descricao: `Estorno: ${compra.descricao ?? 'despesa'} (parcelas canceladas)`,
    contaId: compra.cartao_conta_id,
    formaPagamentoId: compra.forma_pagamento_id,
    data: entrada.data,
    acertoEixo: compra.acerto_eixo,
    estornoDeId: compra.id,
    deParcelas: true,
    parcelas: saem.map((p, i) => ({ centavos: centavos[i], faturaId: p.fatura_id, dataPropria: p.data_propria })),
  });
  await copiarQuemPaga(db, compra, estorno.id);
  return { modo: 'estorno' as const, quantidade: saem.length, estorno_id: estorno.id as number };
}

/** Devolve as parcelas retiradas, como estavam. Chamar em transação. */
export async function desfazerCancelamentoDeParcelas(db: Db, pessoaId: number, compraId: number) {
  const compra = await travarCompra(db, pessoaId, compraId);
  const saem: { numero_parcela: number; valor: string; fatura_id: number | null; data_propria: string | null }[] | null =
    compra.parcelas_canceladas_detalhe;
  if (!saem) throw new ErroEstorno(409, 'A despesa não tem parcelas canceladas');
  // não estava em acerto quando cancelou: se está agora, o acerto foi depois
  if (compra.em_acerto) throw new ErroEstorno(409, 'A despesa já entrou num acerto sem essas parcelas; não dá para desfazer');
  for (const p of saem) {
    await db.query('INSERT INTO parcelas (compra_id, numero_parcela, valor, fatura_id, data_propria) VALUES ($1, $2, $3, $4, $5)', [
      compra.id, p.numero_parcela, p.valor, p.fatura_id, p.data_propria,
    ]);
  }
  await db.query('UPDATE compras SET parcelas_canceladas_detalhe = NULL, total_parcelas = total_parcelas + $2 WHERE id = $1', [
    compra.id, saem.length,
  ]);
}
