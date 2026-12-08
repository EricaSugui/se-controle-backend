import { SQL_ESPACO_EXTRA } from './espacoPorMoeda';
import pool from '../db';
import { competenciaParaData, adicionarMesesCompetencia } from '../utils/competencia';

interface DashboardCasa {
  id: number;
  nome: string;
  usa_custeio: boolean;
  pessoal: boolean; // espaço pessoal (Casa Pessoal)
  receitas_total: number;
  gastos_total: number;
  saldo_casa: number;
  percentual_custeio: number;
  minha_parte: number;
  moeda: string; // moeda da casa: todo valor dela é nesta moeda
  pais: string;
}

interface Dashboard {
  competencia: string;
  /** Soma só das casas em reais (o que a versão antiga do app espera). */
  minha_parte_total: number;
  /** Minha parte por moeda; nenhuma soma mistura moedas. */
  minha_parte_por_moeda: Record<string, number>;
  casas: DashboardCasa[];
}

type LinhaDeRateio = { casa_id: number; compra_id: number; valor: string | number; pessoa_id: number; percentual: string | number | null };

/** Por casa: quanto está em despesas com rateio próprio e quanto disso é meu. */
export function partesDoRateioProprio(linhas: LinhaDeRateio[], pessoaId: number) {
  const compras = new Map<number, LinhaDeRateio[]>();
  for (const l of linhas) compras.set(l.compra_id, [...(compras.get(l.compra_id) ?? []), l]);

  const porCasa = new Map<number, { total: number; minha: number }>();
  for (const pagadores of compras.values()) {
    // mesma regra do acerto: sem percentual, divide o que falta até 100
    const explicito = pagadores.reduce((s, p) => s + Number(p.percentual ?? 0), 0);
    const semPercentual = pagadores.filter((p) => p.percentual === null).length;
    const cada = semPercentual > 0 ? Math.max(0, 100 - explicito) / semPercentual : 0;
    const soma = explicito + cada * semPercentual;
    if (soma <= 0) continue;
    const eu = pagadores.find((p) => p.pessoa_id === pessoaId);
    const meu = eu ? Number(eu.percentual ?? cada) / soma : 0;
    const valor = Number(pagadores[0].valor);
    const atual = porCasa.get(pagadores[0].casa_id) ?? { total: 0, minha: 0 };
    porCasa.set(pagadores[0].casa_id, { total: atual.total + valor, minha: atual.minha + valor * meu });
  }
  return porCasa;
}

export async function calcularResumo(
  competencia: string,
  pessoaId: number,
  eixo: 'caixa' | 'competencia' = 'caixa',
  casaId?: number,
  // P1: versão antiga do app não recebe casas que não são em reais
  incluirEstrangeiras = true,
  db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> } = pool,
  // app sem a capacidade espaco-por-moeda não recebe os espaços pessoais extras
  incluirEspacosExtras = true
): Promise<Dashboard> {
  const casasParams: unknown[] = [pessoaId];
  let casasQuery = `SELECT c.id, c.nome, c.usa_custeio, c.pessoal, c.moeda, c.pais FROM casas c
     JOIN casa_pessoas cp ON cp.casa_id = c.id
     WHERE c.ativo = true AND cp.pessoa_id = $1`;
  if (casaId !== undefined) {
    casasParams.push(casaId);
    casasQuery += ' AND c.id = $2';
  }
  if (!incluirEstrangeiras) casasQuery += " AND c.moeda = 'BRL'";
  if (!incluirEspacosExtras) casasQuery += ` AND NOT ${SQL_ESPACO_EXTRA('c')}`;
  casasQuery += ' ORDER BY c.nome';
  const { rows: casasRows } = await db.query(casasQuery, casasParams);

  const gastosQuery = eixo === 'competencia'
    ? `SELECT c.casa_id, COALESCE(SUM(p.valor), 0) AS total
       FROM compras c JOIN parcelas p ON p.compra_id = c.id
       WHERE c.competencia = $1 AND c.status = 'ativa' GROUP BY c.casa_id`
    : `SELECT casa_id, COALESCE(SUM(valor), 0) AS total
       FROM parcelas_com_caixa WHERE data_caixa >= $1 AND data_caixa < $2 GROUP BY casa_id`;
  const gastosParams = eixo === 'competencia'
    ? [competencia]
    : [competenciaParaData(competencia), competenciaParaData(adicionarMesesCompetencia(competencia, 1))];

  const { rows: gastosRows } = await db.query(gastosQuery, gastosParams);
  const gastosPorCasa: Record<number, number> = {};
  gastosRows.forEach((row: any) => { gastosPorCasa[row.casa_id] = Number(row.total); });

  const { rows: receitasRows } = await db.query(
    `SELECT casa_id, COALESCE(SUM(valor_liquido), 0) AS total
     FROM receitas WHERE competencia = $1 GROUP BY casa_id`,
    [competencia]
  );
  const receitasPorCasa: Record<number, number> = {};
  receitasRows.forEach((row: any) => { receitasPorCasa[row.casa_id] = Number(row.total); });

  // despesas com rateio próprio: a minha parte nelas é a da compra, não o
  // percentual da casa
  const { rows: rateioRows } = await db.query(
    eixo === 'competencia'
      ? `SELECT c.casa_id, c.id AS compra_id, sum(p.valor) AS valor, cp.pessoa_id, cp.percentual
           FROM compras c JOIN parcelas p ON p.compra_id = c.id JOIN compra_pagadores cp ON cp.compra_id = c.id
          WHERE c.competencia = $1 AND c.status = 'ativa' AND c.casa_id = ANY($2::int[])
          GROUP BY c.casa_id, c.id, cp.pessoa_id, cp.percentual`
      : `SELECT x.casa_id, x.compra_id, sum(x.valor) AS valor, cp.pessoa_id, cp.percentual
           FROM parcelas_com_caixa x JOIN compra_pagadores cp ON cp.compra_id = x.compra_id
          WHERE x.data_caixa >= $1 AND x.data_caixa < $2 AND x.casa_id = ANY($3::int[])
          GROUP BY x.casa_id, x.compra_id, cp.pessoa_id, cp.percentual`,
    [...gastosParams, casasRows.map((c: any) => c.id)]
  );
  const rateios = partesDoRateioProprio(rateioRows, pessoaId);

  const casas: DashboardCasa[] = [];
  let minhaParteTotal = 0;
  const minhaPartePorMoeda: Record<string, number> = {};

  for (const casa of casasRows) {
    const gastosCasa = gastosPorCasa[casa.id] || 0;
    const receitasCasa = receitasPorCasa[casa.id] || 0;

    // percentual do PRÓPRIO usuário — sem o filtro de pessoa, LIMIT 1
    // devolvia uma linha arbitrária quando a casa tem custeio compartilhado
    const { rows: percentualRows } = await db.query(
      `SELECT percentual FROM percentuais_custeio
       WHERE casa_id = $1 AND competencia = $2 AND pessoa_id = $3 LIMIT 1`,
      [casa.id, competencia, pessoaId]
    );
    const percentual = percentualRows.length > 0 ? Number(percentualRows[0].percentual) : 100;
    const rateio = rateios.get(casa.id) ?? { total: 0, minha: 0 };
    const minhaParte = (gastosCasa - rateio.total) * (percentual / 100) + rateio.minha;

    casas.push({
      id: casa.id,
      nome: casa.nome,
      receitas_total: receitasCasa,
      gastos_total: gastosCasa,
      saldo_casa: receitasCasa - gastosCasa,
      percentual_custeio: percentual,
      minha_parte: minhaParte,
      usa_custeio: casa.usa_custeio,
      pessoal: casa.pessoal,
      moeda: casa.moeda,
      pais: casa.pais,
    });
    // nenhuma soma mistura moedas: o total antigo é só das casas em reais
    if (casa.moeda === 'BRL') minhaParteTotal += minhaParte;
    minhaPartePorMoeda[casa.moeda] = (minhaPartePorMoeda[casa.moeda] ?? 0) + minhaParte;
  }

  return { competencia, minha_parte_total: minhaParteTotal, minha_parte_por_moeda: minhaPartePorMoeda, casas };
}
