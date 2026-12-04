// Conferência com o saldo do banco: quanto o Tenência diz que a conta tinha no
// fim de um dia, quanto o banco diz, e de onde vem a diferença. Só mostra:
// não altera saldo nem cria lançamento.
// Plano: se-controle-workspace, docs/planos/estorno-e-transferencias.md, seção 3.
//
// "Saldo do Tenência" conta só o que está lançado: saldo-base + receitas,
// débitos diretos e faturas (no vencimento, como a projeção) depois da data do
// saldo-base e até o dia conferido. Fixas previstas e não resolvidas ficam fora.
//
// A diferença (banco − Tenência) é separada em quatro partes que somam
// exatamente ela:
// - linhas do extrato sem efeito (pendentes ou resolvidas sem lançamento);
// - faturas: o que o extrato mostra pago x o que o Tenência conta no vencimento;
// - lançamentos sem linha no extrato;
// - linha e lançamento ligados que não se anulam no período (data ou valor);
// e o resto, "sem explicação" (saldo-base errado, trecho sem extrato ou o
// próprio saldo do banco).

import { SaldoInformado } from './extrato/tipos';
import { ehPagamentoDeFatura } from './extrato/revisao';

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

const BANCO_ITAU = '0341';

export type ItemConferencia = {
  tipo: 'linha' | 'compra' | 'receita' | 'fatura';
  id: number;
  data: string;
  /** Com sinal: entradas positivas, saídas negativas. */
  valor: number;
  descricao: string;
  /** Linha sem efeito: pendente, transferencia, estorno ou outro. */
  situacao?: string;
};

/** `total` é quanto o grupo pesa na diferença (banco − Tenência). */
export type Grupo = { total: number; itens: ItemConferencia[] };

export type DiaConferido = { data: string; banco: number; tenencia: number; diferenca: number };

export type Conferencia = {
  conta: { id: number; nome: string; saldo_base: number | null; saldo_base_data: string | null };
  data: string;
  saldo_banco: number;
  situacao: 'ok' | 'sem_saldo_base' | 'antes_do_saldo_base';
  saldo_tenencia: number | null;
  diferenca: number | null;
  linhas_sem_efeito: Grupo;
  faturas: { total: number; pagas: ItemConferencia[]; contadas: ItemConferencia[] };
  lancamentos_sem_linha: Grupo;
  datas_ou_valores: Grupo;
  sem_explicacao: number;
  dias: DiaConferido[];
  primeiro_dia_diferente: string | null;
  /** Há bancos em que o saldo de alguns dias não fecha com os próprios movimentos. */
  dias_sao_pista: boolean;
  /** Trechos entre o saldo-base e o dia sem extrato importado. */
  sem_extrato: { de: string; ate: string }[];
  /** O dia conferido ainda não acabou: o saldo pode mudar. */
  dia_em_aberto: boolean;
};

const centavos = (v: unknown) => Math.round(Number(v) * 100);
const reais = (c: number) => c / 100;
const soma = (itens: { c: number }[]) => itens.reduce((total, i) => total + i.c, 0);

function diaSeguinte(data: string, dias = 1): string {
  const d = new Date(`${data}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

export function trechosSemCobertura(
  periodos: { inicio: string; fim: string }[],
  de: string,
  ate: string
): { de: string; ate: string }[] {
  const lacunas: { de: string; ate: string }[] = [];
  let falta = de;
  for (const p of [...periodos].sort((a, b) => a.inicio.localeCompare(b.inicio))) {
    if (falta > ate) break;
    if (p.fim < falta) continue;
    if (p.inicio > falta) lacunas.push({ de: falta, ate: p.inicio > ate ? ate : diaSeguinte(p.inicio, -1) });
    falta = diaSeguinte(p.fim);
  }
  if (falta <= ate) lacunas.push({ de: falta, ate });
  return lacunas;
}

type Lancamento = {
  tipo: 'compra' | 'receita' | 'fatura';
  id: number;
  parcela: number | null;
  data: string;
  c: number;
  descricao: string;
};

/** Tudo o que o Tenência lançou na conta depois de `de` e até `ate`. */
async function lancamentosDaConta(db: Consulta, contaId: number, de: string, ate: string): Promise<Lancamento[]> {
  const { rows } = await db.query(
    `SELECT 'receita' AS tipo, r.id, NULL::int AS parcela, r.data::text AS data, r.valor_liquido AS valor,
            COALESCE(r.observacao, 'Receita') AS descricao
       FROM receitas r
      WHERE r.conta_destino_id = $1 AND r.data > $2 AND r.data <= $3
     UNION ALL
     SELECT 'compra', p.compra_id, p.numero_parcela, p.data_propria::text, -p.valor,
            COALESCE(p.descricao, 'Despesa')
       FROM parcelas_com_caixa p
      WHERE p.cartao_conta_id = $1 AND p.data_propria > $2 AND p.data_propria <= $3
     UNION ALL
     SELECT 'fatura', f.id, NULL, f.data_vencimento::text, -SUM(p.valor),
            'Fatura ' || cc.nome || ' (' || f.mes_referencia || ')'
       FROM faturas f
       JOIN cartoes_contas cc ON cc.id = f.cartao_conta_id
       JOIN parcelas p ON p.fatura_id = f.id
      WHERE cc.conta_debito_id = $1 AND f.data_vencimento > $2 AND f.data_vencimento <= $3
      GROUP BY f.id, f.data_vencimento, f.mes_referencia, cc.nome
     HAVING SUM(p.valor) <> 0
      ORDER BY 4, 2`,
    [contaId, de, ate]
  );
  return rows.map((r) => ({ tipo: r.tipo, id: r.id, parcela: r.parcela, data: r.data, c: centavos(r.valor), descricao: r.descricao }));
}

type Linha = {
  id: number;
  data: string;
  c: number;
  descricao: string;
  acao: string | null;
  compraId: number | null;
  compraParcela: number | null;
  receitaId: number | null;
  motivo: string | null;
};

/** Linhas do extrato no período, mais as de fora ligadas a um lançamento de dentro. */
async function linhasDaConta(db: Consulta, contaId: number, de: string, ate: string, lancamentos: Lancamento[]): Promise<Linha[]> {
  const compras = lancamentos.filter((l) => l.tipo === 'compra').map((l) => l.id);
  const receitas = lancamentos.filter((l) => l.tipo === 'receita').map((l) => l.id);
  const { rows } = await db.query(
    `SELECT id, data_lancamento::text AS data, valor, COALESCE(contraparte, descricao) AS descricao, descricao AS texto,
            acao, compra_id, compra_parcela, receita_id, motivo_sem_lancamento
       FROM movimentos_bancarios
      WHERE cartao_conta_id = $1
        AND ((data_lancamento > $2 AND data_lancamento <= $3) OR compra_id = ANY($4::int[]) OR receita_id = ANY($5::int[]))
      ORDER BY data_lancamento, id`,
    [contaId, de, ate, compras, receitas]
  );
  return rows.map((r) => ({
    id: r.id,
    data: r.data,
    c: centavos(r.valor),
    descricao: r.descricao,
    acao: ehPagamentoDeFatura({ acao: r.acao, descricao: r.texto }) ? 'fatura' : r.acao,
    compraId: r.compra_id,
    compraParcela: r.compra_parcela,
    receitaId: r.receita_id,
    motivo: r.motivo_sem_lancamento,
  }));
}

/** Saldo por dia guardado nas importações da conta; a importação mais nova vence. */
export async function saldosGuardados(db: Consulta, contaId: number): Promise<SaldoInformado[]> {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (s->>'data') s->>'data' AS data, (s->>'centavos')::bigint AS centavos
       FROM importacoes_extrato i, jsonb_array_elements(i.saldos) s
      WHERE i.cartao_conta_id = $1
      ORDER BY s->>'data', i.created_at DESC, i.id DESC`,
    [contaId]
  );
  return rows.map((r) => ({ data: r.data, centavos: Number(r.centavos) }));
}

export async function conferirSaldo(
  db: Consulta,
  contaId: number,
  informado: { data: string; centavos: number },
  hoje: string
): Promise<Conferencia | null> {
  const { rows } = await db.query(
    'SELECT id, nome, saldo_base, saldo_base_data::text AS saldo_base_data FROM cartoes_contas WHERE id = $1',
    [contaId]
  );
  if (rows.length === 0) return null;
  const conta = rows[0];
  const base: string | null = conta.saldo_base === null ? null : conta.saldo_base_data;
  const vazia: Conferencia = {
    conta: {
      id: conta.id,
      nome: conta.nome,
      saldo_base: conta.saldo_base === null ? null : Number(conta.saldo_base),
      saldo_base_data: conta.saldo_base_data,
    },
    data: informado.data,
    saldo_banco: reais(informado.centavos),
    situacao: 'ok',
    saldo_tenencia: null,
    diferenca: null,
    linhas_sem_efeito: { total: 0, itens: [] },
    faturas: { total: 0, pagas: [], contadas: [] },
    lancamentos_sem_linha: { total: 0, itens: [] },
    datas_ou_valores: { total: 0, itens: [] },
    sem_explicacao: 0,
    dias: [],
    primeiro_dia_diferente: null,
    dias_sao_pista: false,
    sem_extrato: [],
    dia_em_aberto: informado.data >= hoje,
  };
  if (base === null) return { ...vazia, situacao: 'sem_saldo_base' };
  // o saldo-base vale no fim do dia dele: antes disso não há o que comparar
  if (informado.data < base) return { ...vazia, situacao: 'antes_do_saldo_base' };

  const saldoBase = centavos(conta.saldo_base);
  const lancamentos = await lancamentosDaConta(db, contaId, base, informado.data);
  const linhas = await linhasDaConta(db, contaId, base, informado.data, lancamentos);
  const noPeriodo = (data: string) => data > base && data <= informado.data;
  const tenenciaEm = (data: string) => saldoBase + soma(lancamentos.filter((l) => l.data <= data));
  const diferenca = informado.centavos - tenenciaEm(informado.data);

  const item = (l: Linha, c = l.c, situacao?: string): ItemConferencia => ({
    tipo: 'linha', id: l.id, data: l.data, valor: reais(c), descricao: l.descricao, ...(situacao ? { situacao } : {}),
  });
  const deLancamento = (l: Lancamento): ItemConferencia => ({
    tipo: l.tipo, id: l.id, data: l.data, valor: reais(l.c), descricao: l.descricao,
  });

  const semEfeito: Linha[] = [];
  const pagasFatura: Linha[] = [];
  const ligadas: Linha[] = [];
  for (const l of linhas) {
    if (l.compraId !== null || l.receitaId !== null) ligadas.push(l);
    else if (!noPeriodo(l.data)) continue;
    else if (l.motivo === 'fatura' || (l.motivo === null && l.acao === 'fatura')) pagasFatura.push(l);
    else semEfeito.push(l);
  }

  // cada lançamento é coberto por no máximo uma linha
  const cobertos = new Set<Lancamento>();
  const desencontros: ItemConferencia[] = [];
  let totalDesencontros = 0;
  for (const l of ligadas) {
    const dele = lancamentos.filter(
      (x) =>
        !cobertos.has(x) &&
        (l.receitaId !== null
          ? x.tipo === 'receita' && x.id === l.receitaId
          : x.tipo === 'compra' && x.id === l.compraId && (l.compraParcela === null || x.parcela === l.compraParcela))
    );
    dele.forEach((x) => cobertos.add(x));
    const peso = (noPeriodo(l.data) ? l.c : 0) - soma(dele);
    if (peso === 0) continue;
    totalDesencontros += peso;
    desencontros.push(item(l, peso));
  }

  const contadas = lancamentos.filter((l) => l.tipo === 'fatura');
  const semLinha = lancamentos.filter((l) => l.tipo !== 'fatura' && !cobertos.has(l));

  const totalSemEfeito = soma(semEfeito);
  const totalFaturas = soma(pagasFatura) - soma(contadas);
  const totalSemLinha = -soma(semLinha);

  const { rows: lotes } = await db.query(
    `SELECT periodo_inicio::text AS inicio, periodo_fim::text AS fim, banco
       FROM importacoes_extrato
      WHERE cartao_conta_id = $1 AND periodo_inicio IS NOT NULL AND periodo_fim IS NOT NULL
      ORDER BY created_at DESC, id DESC`,
    [contaId]
  );

  const dias: DiaConferido[] = (await saldosGuardados(db, contaId))
    .filter((s) => s.data >= base && s.data <= informado.data)
    .map((s) => ({ data: s.data, banco: reais(s.centavos), tenencia: reais(tenenciaEm(s.data)), diferenca: reais(s.centavos - tenenciaEm(s.data)) }));

  return {
    ...vazia,
    saldo_tenencia: reais(tenenciaEm(informado.data)),
    diferenca: reais(diferenca),
    linhas_sem_efeito: { total: reais(totalSemEfeito), itens: semEfeito.map((l) => item(l, l.c, l.motivo ?? 'pendente')) },
    faturas: { total: reais(totalFaturas), pagas: pagasFatura.map((l) => item(l)), contadas: contadas.map(deLancamento) },
    lancamentos_sem_linha: { total: reais(totalSemLinha), itens: semLinha.map(deLancamento) },
    datas_ou_valores: { total: reais(totalDesencontros), itens: desencontros },
    sem_explicacao: reais(diferenca - totalSemEfeito - totalFaturas - totalSemLinha - totalDesencontros),
    dias,
    primeiro_dia_diferente: dias.find((d) => d.diferenca !== 0)?.data ?? null,
    dias_sao_pista: lotes[0]?.banco === BANCO_ITAU,
    sem_extrato: informado.data > base ? trechosSemCobertura(lotes, diaSeguinte(base), informado.data) : [],
  };
}
