import pool from '../db';
import { adicionarMesesCompetencia, competenciaParaData, dataParaCompetencia, mesesEntre } from '../utils/competencia';
import { hojeNoFuso } from '../utils/fuso';

// Diferente do lado das despesas (que tem 4 estados de linha do tempo),
// receitas fixas usam 3: recebido | aguardando (dentro do esperado + folga) |
// atrasado. 'justificado' = competência sem lançamento mas com exceção
// registrada — resolvida com explicação, não recebida.
export type StatusReceitaFixa = 'recebido' | 'aguardando' | 'atrasado' | 'justificado';

export interface ItemStatusReceitaFixa {
  receita_fixa_id: number;
  descricao: string;
  casa_id: number | null;
  pessoa_id: number | null;
  origem_id: number;
  origem_nome: string;
  tipo_confiabilidade: string;
  valor_esperado: number | null;
  // P2b-2: contrato em outra moeda (o recebimento herda)
  moeda_original: string | null;
  valor_original_esperado: number | null;
  periodicidade: string;
  competencia: string;
  data_esperada: string;
  status: StatusReceitaFixa;
  // Só quando 'recebido': o que foi lançado para a ocorrência.
  realizado_em: string | null; // data do recebimento mais recente (pode faltar)
  valor_realizado: number | null; // soma dos valores líquidos vinculados
  lancamentos: number; // quantas receitas vinculadas (0 se não recebida)
}

export const FOLGA_DIAS_PADRAO = 3;

const ORDEM_STATUS: Record<StatusReceitaFixa, number> = {
  atrasado: 0,
  aguardando: 1,
  recebido: 2,
  justificado: 3,
};

function adicionarDias(dataISO: string, dias: number): string {
  const data = new Date(dataISO);
  data.setUTCDate(data.getUTCDate() + dias);
  return data.toISOString().slice(0, 10);
}

// Data esperada de recebimento da competência: dia clampado ao último dia do
// mês (contrato com dia 31 cai em 28/29 de fevereiro).
function calcularDataEsperada(competencia: string, diaEsperado: number): string {
  const primeiroDia = competenciaParaData(competencia); // YYYY-MM-01
  const ano = parseInt(primeiroDia.slice(0, 4), 10);
  const mes = parseInt(primeiroDia.slice(5, 7), 10);
  const ultimoDia = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
  const dia = Math.min(diaEsperado, ultimoDia);
  return `${primeiroDia.slice(0, 8)}${String(dia).padStart(2, '0')}`;
}

// Gera as competências esperadas de cada receita fixa visível (da vigência até
// hoje; mensal de 1 em 1, anual de 12 em 12 a partir do mês-âncora) e compara
// com as receitas vinculadas (receita_fixa_id + competencia_referencia).
// - com `competencia`: retorna tudo daquela competência, inclusive recebidos
// - sem `competencia`: retorna só o que está em aberto
export async function calcularStatusReceitasFixas(
  pessoaId: number,
  opcoes: { competencia?: string; folgaDias?: number; fusoHorario?: string } = {}
): Promise<ItemStatusReceitaFixa[]> {
  // "hoje" no fuso de quem consulta — a mesma linha pode estar 'aguardando'
  // para quem vê do Havaí e 'atrasado' para quem vê de São Paulo
  const hoje = hojeNoFuso(opcoes.fusoHorario);
  const folgaDias = opcoes.folgaDias ?? FOLGA_DIAS_PADRAO;

  const { rows: receitasFixas } = await pool.query(
    `SELECT rf.id, rf.casa_id, rf.pessoa_id, rf.origem_id, rf.descricao,
            rf.tipo_confiabilidade, rf.valor_esperado, rf.periodicidade, rf.dia_esperado_recebimento,
            rf.moeda_original, rf.valor_original_esperado,
            rf.vigente_desde::text AS vigente_desde, rf.vigente_ate::text AS vigente_ate,
            o.nome AS origem_nome
     FROM receitas_fixas rf
     JOIN origens_receita o ON o.id = rf.origem_id
     WHERE (rf.pessoa_id = $1
        OR rf.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1))`,
    [pessoaId]
  );
  if (receitasFixas.length === 0) return [];

  // Por ocorrência recebida: data mais recente, soma e quantidade.
  const { rows: recebidas } = await pool.query(
    `SELECT r.receita_fixa_id, r.competencia_referencia,
            MAX(r.data)::text AS realizado_em, SUM(r.valor_liquido) AS valor_realizado,
            COUNT(*)::int AS lancamentos
     FROM receitas r
     WHERE r.receita_fixa_id = ANY($1)
     GROUP BY r.receita_fixa_id, r.competencia_referencia`,
    [receitasFixas.map((r) => r.id)]
  );
  const recebidasMap = new Map(recebidas.map((r) => [`${r.receita_fixa_id}|${r.competencia_referencia}`, r]));

  const { rows: excecoes } = await pool.query(
    'SELECT receita_fixa_id, competencia_referencia FROM receita_fixa_excecoes WHERE receita_fixa_id = ANY($1)',
    [receitasFixas.map((r) => r.id)]
  );
  const excecoesSet = new Set(excecoes.map((e) => `${e.receita_fixa_id}|${e.competencia_referencia}`));

  const itens: ItemStatusReceitaFixa[] = [];

  for (const receitaFixa of receitasFixas) {
    const competenciaInicio = dataParaCompetencia(receitaFixa.vigente_desde);
    const fimVigencia = receitaFixa.vigente_ate !== null && receitaFixa.vigente_ate < hoje ? receitaFixa.vigente_ate : hoje;
    const totalMeses = mesesEntre(competenciaInicio, dataParaCompetencia(fimVigencia));
    const passo = receitaFixa.periodicidade === 'anual' ? 12 : 1;

    for (let meses = 0; meses <= totalMeses; meses += passo) {
      const competencia = adicionarMesesCompetencia(competenciaInicio, meses);
      if (opcoes.competencia !== undefined && competencia !== opcoes.competencia) continue;

      const realizado = recebidasMap.get(`${receitaFixa.id}|${competencia}`);
      const recebida = realizado !== undefined;
      const justificada = !recebida && excecoesSet.has(`${receitaFixa.id}|${competencia}`);
      // sem filtro: só em aberto — recebido e justificado estão resolvidos
      if ((recebida || justificada) && opcoes.competencia === undefined) continue;

      const dataEsperada = calcularDataEsperada(competencia, receitaFixa.dia_esperado_recebimento);
      let status: StatusReceitaFixa;
      if (recebida) status = 'recebido';
      else if (justificada) status = 'justificado';
      else if (hoje <= adicionarDias(dataEsperada, folgaDias)) status = 'aguardando';
      else status = 'atrasado';

      itens.push({
        receita_fixa_id: receitaFixa.id,
        descricao: receitaFixa.descricao,
        casa_id: receitaFixa.casa_id,
        pessoa_id: receitaFixa.pessoa_id,
        origem_id: receitaFixa.origem_id,
        origem_nome: receitaFixa.origem_nome,
        tipo_confiabilidade: receitaFixa.tipo_confiabilidade,
        valor_esperado: receitaFixa.valor_esperado,
        moeda_original: receitaFixa.moeda_original ?? null,
        valor_original_esperado: receitaFixa.valor_original_esperado != null ? Number(receitaFixa.valor_original_esperado) : null,
        periodicidade: receitaFixa.periodicidade,
        competencia,
        data_esperada: dataEsperada,
        status,
        realizado_em: realizado?.realizado_em ?? null,
        valor_realizado: realizado ? Number(realizado.valor_realizado) : null,
        lancamentos: realizado?.lancamentos ?? 0,
      });
    }
  }

  itens.sort((a, b) =>
    ORDEM_STATUS[a.status] - ORDEM_STATUS[b.status]
    || a.data_esperada.localeCompare(b.data_esperada)
    || a.receita_fixa_id - b.receita_fixa_id
  );
  return itens;
}
