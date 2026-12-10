import pool from '../db';
import { podeConta } from './extrato/transferencia';
import { adicionarMesesCompetencia, competenciaParaData, dataParaCompetencia, mesesEntre } from '../utils/competencia';
import { hojeNoFuso } from '../utils/fuso';
import { calcularDatasFatura, calcularMesReferenciaFatura } from '../utils/fatura';
import { saldoPeloLancado } from './conferenciaSaldo';

export type TipoEvento = 'receita' | 'receita_esperada' | 'parcela_debito' | 'fatura' | 'despesa_esperada' | 'pagamento_acerto' | 'transferencia' | 'repasse' | 'parcela_divida' | 'quitacao_divida';

export interface EventoProjecao {
  data: string;
  tipo: TipoEvento;
  descricao: string;
  valor: number; // com sinal: entradas positivas, saídas negativas
  valor_indefinido?: boolean; // receita esperada de contrato sem valor_esperado
}

export interface ContaProjetada {
  conta: { id: number; nome: string; tipo: string; titular_id: number; titular_nome: string };
  saldo_base: number | null;
  saldo_base_data: string | null;
  sem_saldo_base: boolean;
  fluxo_liquido: number;
  saldo_projetado: number | null; // null quando não há saldo_base
  eventos: EventoProjecao[];
}

export interface AvisoProjecao {
  tipo: 'cartao_sem_conta_debito' | 'despesas_fixas_sem_meio_padrao' | 'receitas_fixas_sem_conta_destino';
  mensagem: string;
  quantidade: number;
}

export interface SaldoProjetado {
  hoje: string;
  ate: string;
  contas: ContaProjetada[];
  avisos: AvisoProjecao[];
}

function ultimoDiaMesSeguinte(dataISO: string): string {
  const ano = parseInt(dataISO.slice(0, 4), 10);
  const mes = parseInt(dataISO.slice(5, 7), 10); // 1-based
  return new Date(Date.UTC(ano, mes + 1, 0)).toISOString().slice(0, 10);
}

// dia esperado clampado ao último dia do mês da competência (mesma regra dos
// services de status)
function dataEsperadaNaCompetencia(competencia: string, diaEsperado: number): string {
  const primeiroDia = competenciaParaData(competencia);
  const ano = parseInt(primeiroDia.slice(0, 4), 10);
  const mes = parseInt(primeiroDia.slice(5, 7), 10);
  const ultimoDia = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
  return `${primeiroDia.slice(0, 8)}${String(Math.min(diaEsperado, ultimoDia)).padStart(2, '0')}`;
}

// Competências esperadas de um contrato dentro do horizonte da projeção —
// diferente dos services de status (que param em "hoje"), aqui o limite é a
// data `ate` do usuário, porque a projeção olha para frente.
function competenciasEsperadas(vigenteDesde: string, vigenteAte: string | null, periodicidade: string, ate: string): string[] {
  const inicio = dataParaCompetencia(vigenteDesde);
  const fimData = vigenteAte !== null && vigenteAte < ate ? vigenteAte : ate;
  const totalMeses = mesesEntre(inicio, dataParaCompetencia(fimData));
  const passo = periodicidade === 'anual' ? 12 : 1;

  const competencias: string[] = [];
  for (let meses = 0; meses <= totalMeses; meses += passo) {
    competencias.push(adicionarMesesCompetencia(inicio, meses));
  }
  return competencias;
}

export async function calcularSaldoProjetado(
  pessoaId: number,
  // comCarteira: app que sabe mostrar a carteira de dinheiro vivo (só a própria, em reais)
  opcoes: { ate?: string; fusoHorario?: string; comCarteira?: boolean } = {}
): Promise<SaldoProjetado> {
  const hoje = hojeNoFuso(opcoes.fusoHorario);
  const ate = opcoes.ate ?? ultimoDiaMesSeguinte(hoje);

  // contas no escopo: próprias, ou compartilhadas COM SALDO em casas do usuário
  const { rows: contas } = await pool.query(
    `SELECT cc.id, cc.nome, cc.tipo, cc.titular_id, p.nome AS titular_nome,
            cc.saldo_base, cc.saldo_base_data::text AS saldo_base_data
     FROM cartoes_contas cc
     JOIN pessoas p ON p.id = cc.titular_id
     WHERE cc.tipo IN ('debito', 'aplicacao', 'dinheiro') AND cc.ativo = true AND cc.moeda = 'BRL'
       AND (cc.tipo <> 'dinheiro' OR ($2::boolean AND cc.titular_id = $1))
       AND (cc.titular_id = $1 OR EXISTS (
         SELECT 1 FROM cartao_casa_visibilidade v
         WHERE v.cartao_id = cc.id AND v.compartilhado = true AND v.compartilha_saldo = true
           AND v.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1)
       ))
     ORDER BY cc.nome, cc.id`,
    [pessoaId, opcoes.comCarteira === true]
  );
  // a carteira vale na hora em que o valor foi informado: o que já aconteceu até hoje entra no saldo de hoje
  for (const conta of contas) {
    if (conta.tipo === 'dinheiro' && conta.saldo_base !== null) {
      conta.saldo_base = await saldoPeloLancado(pool as any, conta.id, { saldo: Number(conta.saldo_base), data: conta.saldo_base_data }, hoje);
      conta.saldo_base_data = hoje;
    }
  }

  const eventosPorConta = new Map<number, EventoProjecao[]>();
  // saldo_base vale no FIM do dia saldo_base_data: eventos contam se
  // data > início (exclusivo) e data <= ate. Sem saldo_base, projeta só os
  // fluxos a partir de hoje.
  const inicioPorConta = new Map<number, string>();
  for (const conta of contas) {
    eventosPorConta.set(conta.id, []);
    inicioPorConta.set(conta.id, conta.saldo_base_data ?? hoje);
  }
  const contaIds = contas.map((c) => c.id);

  function adicionarEvento(contaId: number, evento: EventoProjecao) {
    if (evento.data > (inicioPorConta.get(contaId) as string) && evento.data <= ate) {
      (eventosPorConta.get(contaId) as EventoProjecao[]).push(evento);
    }
  }

  if (contaIds.length > 0) {
    // + receitas lançadas com conta destino (com data; receita sem data não é posicionável no tempo)
    const { rows: receitas } = await pool.query(
      `SELECT conta_destino_id, data::text AS data, valor_liquido, observacao
       FROM receitas WHERE conta_destino_id = ANY($1) AND data IS NOT NULL AND data <= $2`,
      [contaIds, ate]
    );
    for (const r of receitas) {
      adicionarEvento(r.conta_destino_id, {
        data: r.data, tipo: 'receita', descricao: r.observacao ?? 'Receita', valor: r.valor_liquido,
      });
    }

    // - parcelas de débito direto (data_propria) de compras na conta
    const { rows: parcelas } = await pool.query(
      `SELECT cartao_conta_id, data_propria::text AS data, valor, descricao, numero_parcela
       FROM parcelas_com_caixa
       WHERE cartao_conta_id = ANY($1) AND data_propria IS NOT NULL AND data_propria <= $2`,
      [contaIds, ate]
    );
    for (const p of parcelas) {
      adicionarEvento(p.cartao_conta_id, {
        data: p.data, tipo: 'parcela_debito', descricao: p.descricao ?? `Parcela ${p.numero_parcela}`, valor: -p.valor,
      });
    }

    // - parcelas e quitações de empréstimo do banco debitadas da conta (entrega 4 das dívidas). O juro, quando já virou
    //   despesa na conta (parcela paga ou quitação), já entra pelas parcelas de débito acima: aqui vai só o que falta.
    const { rows: parcelasDeDivida } = await pool.query(
      `SELECT d.cartao_conta_id, d.descricao, to_char(p.vencimento, 'YYYY-MM-DD') AS data,
              CASE WHEN p.juros_compra_id IS NOT NULL THEN p.principal ELSE p.valor END AS valor
         FROM divida_parcelas p JOIN dividas d ON d.id = p.divida_id
        WHERE d.cartao_conta_id = ANY($1) AND p.encerrada_por_id IS NULL AND p.vencimento <= $2`,
      [contaIds, ate]
    );
    for (const p of parcelasDeDivida) {
      adicionarEvento(p.cartao_conta_id, { data: p.data, tipo: 'parcela_divida', descricao: `Parcela do empréstimo ${p.descricao}`, valor: -Number(p.valor) });
    }
    const { rows: quitacoes } = await pool.query(
      `SELECT d.cartao_conta_id, d.descricao, to_char(a.data, 'YYYY-MM-DD') AS data,
              CASE WHEN a.juros_compra_id IS NOT NULL THEN a.valor_pago - a.juros ELSE a.valor_pago END AS valor
         FROM divida_antecipacoes a JOIN dividas d ON d.id = a.divida_id
        WHERE d.cartao_conta_id = ANY($1) AND a.data <= $2`,
      [contaIds, ate]
    );
    for (const q of quitacoes) {
      adicionarEvento(q.cartao_conta_id, { data: q.data, tipo: 'quitacao_divida', descricao: `Quitação do empréstimo ${q.descricao}`, valor: -Number(q.valor) });
    }

    // - parcelamento de fatura: as parcelas entram nas faturas do cartão e saem da conta no vencimento delas; a entrada
    //   sai da conta corrente no dia em que o banco a cobra.
    //   O juro, quando já virou despesa no cartão, já está na fatura: aqui vai só o principal. A fatura parcelada, se foi
    //   escolhida, sai pelo valor parcelado (mais a entrada) na leitura das faturas abaixo.
    const { rows: parcelasDeFatura } = await pool.query(
      `SELECT cc.conta_debito_id AS conta_id, cc.dia_fechamento, cc.dia_vencimento, d.descricao, to_char(p.vencimento, 'YYYY-MM-DD') AS data,
              CASE WHEN p.juros_compra_id IS NOT NULL THEN p.principal ELSE p.valor END AS valor
         FROM divida_parcelas p JOIN dividas d ON d.id = p.divida_id JOIN cartoes_contas cc ON cc.id = d.cartao_conta_id
        WHERE d.tipo = 'fatura' AND cc.conta_debito_id = ANY($1) AND p.encerrada_por_id IS NULL`,
      [contaIds]
    );
    const entradasDeFatura = await pool.query(
      `SELECT COALESCE(mb.cartao_conta_id, cc.conta_debito_id) AS conta_id, d.descricao,
              to_char(COALESCE(mb.data_lancamento, d.entrada_data), 'YYYY-MM-DD') AS data, COALESCE(d.entrada, abs(mb.valor)) AS valor
         FROM dividas d JOIN cartoes_contas cc ON cc.id = d.cartao_conta_id
         LEFT JOIN movimentos_bancarios mb ON mb.divida_id = d.id AND mb.divida_entrada
        WHERE d.tipo = 'fatura' AND COALESCE(mb.cartao_conta_id, cc.conta_debito_id) = ANY($1) AND COALESCE(d.entrada, abs(mb.valor)) IS NOT NULL`,
      [contaIds]
    );
    function adicionarNaFatura(f: { conta_id: number; dia_fechamento: number; dia_vencimento: number; data: string }, descricao: string, valor: number) {
      try {
        const mes = calcularMesReferenciaFatura(f.data, f.dia_fechamento, f.dia_vencimento);
        const { data_vencimento } = calcularDatasFatura(mes, f.dia_fechamento, f.dia_vencimento);
        adicionarEvento(f.conta_id, { data: data_vencimento, tipo: 'parcela_divida', descricao, valor: -valor });
      } catch { /* cartão com datas inválidas: fora da projeção */ }
    }
    for (const p of parcelasDeFatura) adicionarNaFatura(p, `Parcelamento de fatura ${p.descricao}`, Number(p.valor));
    // a entrada sai direto da conta corrente, no dia (não passa pela fatura do cartão)
    for (const e of entradasDeFatura.rows) {
      adicionarEvento(e.conta_id, { data: e.data, tipo: 'parcela_divida', descricao: `Entrada do parcelamento ${e.descricao}`, valor: -Number(e.valor) });
    }

    // ± pagamentos de acerto vistos no extrato (valor e data da linha da conta)
    const { rows: acertos } = await pool.query(
      `SELECT cartao_conta_id, data_lancamento::text AS data, valor
         FROM movimentos_bancarios
        WHERE cartao_conta_id = ANY($1) AND acerto_pagamento_id IS NOT NULL AND data_lancamento <= $2`,
      [contaIds, ate]
    );
    for (const a of acertos) {
      adicionarEvento(a.cartao_conta_id, {
        data: a.data, tipo: 'pagamento_acerto', descricao: 'Pagamento de acerto', valor: Number(a.valor),
      });
    }

    // ± transferências entre contas, com ou sem a linha do extrato desse lado.
    // O nome da outra conta só aparece se ela também está nesta projeção; no
    // repasse, o da outra pessoa só para quem acompanha um dos dois lados (quem
    // vê apenas o saldo compartilhado não fica sabendo para quem foi).
    const { rows: transferencias } = await pool.query(
      `SELECT t.cartao_conta_id, t.outra_conta_id, t.data::text AS data, t.valor, t.pendente,
              t.outra_titular_id <> esta.titular_id AS repasse,
              CASE WHEN ${podeConta('esta', '$3')} OR ${podeConta('outra', '$3')} OR t.outra_titular_id = $3 THEN p.nome END AS outra_titular
         FROM transferencias_por_conta t
         JOIN cartoes_contas esta ON esta.id = t.cartao_conta_id
         LEFT JOIN cartoes_contas outra ON outra.id = t.outra_conta_id
         JOIN pessoas p ON p.id = t.outra_titular_id
        WHERE t.cartao_conta_id = ANY($1) AND t.data <= $2`,
      [contaIds, ate, pessoaId]
    );
    for (const t of transferencias) {
      const lado = Number(t.valor) < 0 ? 'para' : 'de';
      const outra = t.repasse
        ? t.outra_titular ?? 'outra pessoa'
        : contas.find((c) => c.id === t.outra_conta_id)?.nome ?? 'outra conta';
      adicionarEvento(t.cartao_conta_id, {
        data: t.data, tipo: t.repasse ? 'repasse' : 'transferencia', valor: Number(t.valor),
        descricao: `${t.repasse ? 'Repasse' : 'Transferência'} ${lado} ${outra}${t.pendente ? ' (pendente de confirmação)' : ''}`,
      });
    }

    // - faturas a vencer de cartões cuja fatura desagua na conta
    const { rows: faturas } = await pool.query(
      `SELECT cc.conta_debito_id AS conta_id, f.data_vencimento::text AS data,
              cc.nome AS cartao_nome, f.mes_referencia, COALESCE(SUM(p.valor), 0) AS valor,
              COALESCE((SELECT SUM(d.principal + COALESCE(d.entrada, 0)) FROM dividas d WHERE d.fatura_id = f.id AND d.tipo = 'fatura'), 0) AS parcelado
       FROM faturas f
       JOIN cartoes_contas cc ON cc.id = f.cartao_conta_id
       LEFT JOIN parcelas_com_caixa p ON p.fatura_id = f.id
       WHERE cc.conta_debito_id = ANY($1) AND f.data_vencimento <= $2
       GROUP BY cc.conta_debito_id, f.id, f.data_vencimento, cc.nome, f.mes_referencia`,
      [contaIds, ate]
    );
    for (const f of faturas) {
      // a fatura parcelada sai só pelo que não foi parcelado
      const valor = Math.max(0, Math.round((Number(f.valor) - Number(f.parcelado)) * 100) / 100);
      if (valor === 0) continue;
      adicionarEvento(f.conta_id, {
        data: f.data, tipo: 'fatura', descricao: `Fatura ${f.cartao_nome} (${f.mes_referencia})`, valor: -valor,
      });
    }

    // + receitas fixas esperadas (não recebidas, não justificadas) com conta destino
    const { rows: receitasFixas } = await pool.query(
      `SELECT id, conta_destino_id, descricao, valor_esperado, periodicidade, dia_esperado_recebimento,
              moeda_original, valor_original_esperado, casa_id, pessoa_id,
              vigente_desde::text AS vigente_desde, vigente_ate::text AS vigente_ate
       FROM receitas_fixas WHERE conta_destino_id = ANY($1)`,
      [contaIds]
    );
    if (receitasFixas.length > 0) {
      const ids = receitasFixas.map((r) => r.id);
      const { rows: recebidas } = await pool.query(
        'SELECT DISTINCT receita_fixa_id, competencia_referencia FROM receitas WHERE receita_fixa_id = ANY($1)', [ids]
      );
      const { rows: excecoes } = await pool.query(
        'SELECT receita_fixa_id, competencia_referencia FROM receita_fixa_excecoes WHERE receita_fixa_id = ANY($1)', [ids]
      );
      const resolvidas = new Set([
        ...recebidas.map((r) => `${r.receita_fixa_id}|${r.competencia_referencia}`),
        ...excecoes.map((e) => `${e.receita_fixa_id}|${e.competencia_referencia}`),
      ]);

      for (const rf of receitasFixas) {
        const valorEsperado = await valorEsperadoDaReceitaFixa(rf);
        for (const competencia of competenciasEsperadas(rf.vigente_desde, rf.vigente_ate, rf.periodicidade, ate)) {
          if (resolvidas.has(`${rf.id}|${competencia}`)) continue;
          adicionarEvento(rf.conta_destino_id, {
            data: dataEsperadaNaCompetencia(competencia, rf.dia_esperado_recebimento),
            tipo: 'receita_esperada',
            descricao: `${rf.descricao} (${competencia})`,
            valor: valorEsperado ?? 0,
            ...(valorEsperado === null ? { valor_indefinido: true } : {}),
          });
        }
      }
    }

    // - despesas fixas esperadas (não pagas, não justificadas) cujo meio padrão
    //   resolve para a conta: conta direta, ou cartão de crédito que desagua nela
    const { rows: despesasFixas } = await pool.query(
      `SELECT df.id, df.descricao, df.valor_referencia, df.periodicidade, df.dia_esperado,
              df.moeda_original, df.valor_original_referencia, df.casa_id, df.pessoa_id,
              df.vigente_desde::text AS vigente_desde, df.vigente_ate::text AS vigente_ate,
              CASE WHEN meio.tipo = 'credito' THEN meio.conta_debito_id ELSE meio.id END AS conta_id
       FROM despesas_fixas df
       JOIN cartoes_contas meio ON meio.id = df.cartao_conta_padrao_id
       WHERE (CASE WHEN meio.tipo = 'credito' THEN meio.conta_debito_id ELSE meio.id END) = ANY($1)`,
      [contaIds]
    );
    if (despesasFixas.length > 0) {
      const ids = despesasFixas.map((d) => d.id);
      const { rows: pagas } = await pool.query(
        "SELECT DISTINCT despesa_fixa_id, competencia_referencia FROM compras WHERE despesa_fixa_id = ANY($1) AND status = 'ativa'", [ids]
      );
      const { rows: excecoes } = await pool.query(
        'SELECT despesa_fixa_id, competencia_referencia FROM despesa_fixa_excecoes WHERE despesa_fixa_id = ANY($1)', [ids]
      );
      const resolvidas = new Set([
        ...pagas.map((p) => `${p.despesa_fixa_id}|${p.competencia_referencia}`),
        ...excecoes.map((e) => `${e.despesa_fixa_id}|${e.competencia_referencia}`),
      ]);

      for (const df of despesasFixas) {
        const valorEsperado = await valorEsperadoDaDespesaFixa(df);
        for (const competencia of competenciasEsperadas(df.vigente_desde, df.vigente_ate, df.periodicidade, ate)) {
          if (resolvidas.has(`${df.id}|${competencia}`)) continue;
          adicionarEvento(df.conta_id, {
            data: dataEsperadaNaCompetencia(competencia, df.dia_esperado),
            tipo: 'despesa_esperada',
            descricao: `${df.descricao} (${competencia})`,
            valor: -valorEsperado,
          });
        }
      }
    }
  }

  const contasProjetadas: ContaProjetada[] = contas.map((conta) => {
    const eventos = (eventosPorConta.get(conta.id) as EventoProjecao[])
      .sort((a, b) => a.data.localeCompare(b.data) || a.descricao.localeCompare(b.descricao));
    const fluxoLiquido = Math.round(eventos.reduce((soma, e) => soma + e.valor, 0) * 100) / 100;
    const semSaldoBase = conta.saldo_base === null;
    return {
      conta: { id: conta.id, nome: conta.nome, tipo: conta.tipo, titular_id: conta.titular_id, titular_nome: conta.titular_nome },
      saldo_base: conta.saldo_base,
      saldo_base_data: conta.saldo_base_data,
      sem_saldo_base: semSaldoBase,
      fluxo_liquido: fluxoLiquido,
      saldo_projetado: semSaldoBase ? null : Math.round((conta.saldo_base + fluxoLiquido) * 100) / 100,
      eventos,
    };
  });

  // avisos de configuração incompleta (não bloqueiam, guiam o usuário)
  const avisos: AvisoProjecao[] = [];
  const { rows: cartoesSemConta } = await pool.query(
    `SELECT nome FROM cartoes_contas
     WHERE titular_id = $1 AND tipo = 'credito' AND ativo = true AND conta_debito_id IS NULL ORDER BY nome`,
    [pessoaId]
  );
  if (cartoesSemConta.length > 0) {
    avisos.push({
      tipo: 'cartao_sem_conta_debito',
      mensagem: `Cartões sem conta de débito vinculada (faturas fora da projeção): ${cartoesSemConta.map((c) => c.nome).join(', ')}`,
      quantidade: cartoesSemConta.length,
    });
  }

  const escopoVisivel = `(pessoa_id = $1 OR casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1))`;
  const { rows: dfSemMeio } = await pool.query(
    `SELECT count(*)::int AS n FROM despesas_fixas
     WHERE ${escopoVisivel} AND cartao_conta_padrao_id IS NULL AND (vigente_ate IS NULL OR vigente_ate >= $2)`,
    [pessoaId, hoje]
  );
  if (dfSemMeio[0].n > 0) {
    avisos.push({
      tipo: 'despesas_fixas_sem_meio_padrao',
      mensagem: `${dfSemMeio[0].n} despesa(s) fixa(s) vigente(s) sem cartão/conta padrão — fora da projeção`,
      quantidade: dfSemMeio[0].n,
    });
  }
  const { rows: rfSemConta } = await pool.query(
    `SELECT count(*)::int AS n FROM receitas_fixas
     WHERE ${escopoVisivel} AND conta_destino_id IS NULL AND (vigente_ate IS NULL OR vigente_ate >= $2)`,
    [pessoaId, hoje]
  );
  if (rfSemConta[0].n > 0) {
    avisos.push({
      tipo: 'receitas_fixas_sem_conta_destino',
      mensagem: `${rfSemConta[0].n} receita(s) fixa(s) vigente(s) sem conta destino — fora da projeção`,
      quantidade: rfSemConta[0].n,
    });
  }

  return { hoje, ate, contas: contasProjetadas, avisos };
}

/**
 * Despesa fixa em outra moeda (P2b): o valor futuro é o valor original vezes a
 * última cotação confirmada (da casa, no contrato da casa; da pessoa, no
 * pessoal), para não envelhecer com o câmbio. Sem histórico, o valor em reais
 * do contrato. Não chama a PTAX: a projeção não depende de serviço externo.
 */
export async function valorEsperadoDaDespesaFixa(df: {
  valor_referencia: unknown;
  moeda_original?: string | null;
  valor_original_referencia?: unknown;
  casa_id?: number | null;
  pessoa_id?: number | null;
}, db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> } = pool): Promise<number> {
  const emReais = Number(df.valor_referencia);
  if (!df.moeda_original || !Number(df.valor_original_referencia)) return emReais;
  const { rows } = await db.query(
    `SELECT (SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id) / c.valor_original AS cotacao
       FROM compras c
      WHERE c.moeda_original = $1 AND c.conversao = 'confirmada' AND c.status = 'ativa'
        AND ($2::int IS NOT NULL AND c.casa_id = $2 OR $2::int IS NULL AND c.pessoa_id = $3)
      ORDER BY c.data DESC, c.id DESC
      LIMIT 1`,
    [df.moeda_original, df.casa_id ?? null, df.pessoa_id ?? null]
  );
  const cotacao = Number(rows[0]?.cotacao);
  return cotacao > 0 ? Math.round(Number(df.valor_original_referencia) * cotacao * 100) / 100 : emReais;
}

/**
 * Receita fixa em outra moeda (P2b-2): o valor futuro é o valor original
 * vezes a última cotação confirmada de receita (da casa, no contrato da casa;
 * da pessoa, no pessoal). Sem histórico, o valor em reais do contrato, que
 * pode faltar (null = valor indefinido, como hoje).
 */
export async function valorEsperadoDaReceitaFixa(rf: {
  valor_esperado: unknown;
  moeda_original?: string | null;
  valor_original_esperado?: unknown;
  casa_id?: number | null;
  pessoa_id?: number | null;
}, db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> } = pool): Promise<number | null> {
  const emReais = rf.valor_esperado === null || rf.valor_esperado === undefined ? null : Number(rf.valor_esperado);
  if (!rf.moeda_original || !Number(rf.valor_original_esperado)) return emReais;
  const { rows } = await db.query(
    `SELECT r.valor_liquido / r.valor_original AS cotacao
       FROM receitas r
      WHERE r.moeda_original = $1 AND r.conversao = 'confirmada' AND r.data IS NOT NULL
        AND ($2::int IS NOT NULL AND r.casa_id = $2 OR $2::int IS NULL AND r.pessoa_id = $3)
      ORDER BY r.data DESC, r.id DESC
      LIMIT 1`,
    [rf.moeda_original, rf.casa_id ?? null, rf.pessoa_id ?? null]
  );
  const cotacao = Number(rows[0]?.cotacao);
  return cotacao > 0 ? Math.round(Number(rf.valor_original_esperado) * cotacao * 100) / 100 : emReais;
}
