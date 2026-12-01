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

export async function calcularResumo(
  competencia: string,
  pessoaId: number,
  eixo: 'caixa' | 'competencia' = 'caixa',
  casaId?: number,
  // P1: versão antiga do app não recebe casas que não são em reais
  incluirEstrangeiras = true,
  db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> } = pool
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
  casasQuery += ' ORDER BY c.nome';
  const { rows: casasRows } = await db.query(casasQuery, casasParams);

  const gastosQuery = eixo === 'competencia'
    ? `SELECT c.casa_id, COALESCE(SUM(p.valor), 0) AS total
       FROM compras c JOIN parcelas p ON p.compra_id = c.id
       WHERE c.competencia = $1 GROUP BY c.casa_id`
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
    const minhaParte = gastosCasa * (percentual / 100);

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
