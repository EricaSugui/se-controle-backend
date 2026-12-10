// Conferência com o saldo do banco: quanto o Tenência diz que a conta tinha no
// fim de um dia, quanto o banco diz, e de onde vem a diferença. A conferência só
// mostra; o que a pessoa pode pedir é corrigir o saldo de partida (com registro
// e desfazer). Nunca cria nem altera lançamento.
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
  tipo: 'linha' | 'compra' | 'receita' | 'fatura' | 'acerto' | 'transferencia';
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

export type Opcao = 'inicio_extrato' | 'dia_conferido';

/** Correção possível do saldo de partida, com o que sobraria de diferença no dia conferido. */
export type OpcaoDeAcerto = { opcao: Opcao; data: string; saldo: number; diferenca_depois: number };

export type Ajuste = {
  id: number;
  saldo_anterior: number | null;
  data_anterior: string | null;
  saldo_novo: number;
  data_nova: string;
  feito_por_nome: string | null;
  criado_em: string;
  /** Falso se o saldo de partida foi mudado depois, por outro caminho. */
  pode_desfazer: boolean;
};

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
  /** No primeiro saldo do extrato: se já há diferença ali, ela vem de antes dele. */
  no_inicio: DiaConferido | null;
  opcoes_de_acerto: OpcaoDeAcerto[];
  ultimo_ajuste: Ajuste | null;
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
  // 'acerto': linha do extrato ligada a um pagamento de acerto (id é o da linha)
  tipo: 'compra' | 'receita' | 'fatura' | 'acerto' | 'transferencia';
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
     SELECT 'acerto', m.id, NULL, m.data_lancamento::text, m.valor, 'Pagamento de acerto'
       FROM movimentos_bancarios m
      WHERE m.cartao_conta_id = $1 AND m.acerto_pagamento_id IS NOT NULL AND m.data_lancamento > $2 AND m.data_lancamento <= $3
     UNION ALL
     SELECT 'transferencia', t.transferencia_id, NULL, t.data::text, t.valor,
            CASE WHEN t.outra_titular_id <> esta.titular_id THEN 'Repasse ' ELSE 'Transferência ' END
              || CASE WHEN t.outra_titular_id <> esta.titular_id
                      THEN CASE WHEN t.valor < 0 THEN 'enviado' ELSE 'recebido' END
                      ELSE CASE WHEN t.valor < 0 THEN 'enviada' ELSE 'recebida' END END
       FROM transferencias_por_conta t
       JOIN cartoes_contas esta ON esta.id = t.cartao_conta_id
      WHERE t.cartao_conta_id = $1 AND t.data > $2 AND t.data <= $3
     UNION ALL
     SELECT 'fatura', f.id, NULL, f.data_vencimento::text, -SUM(p.valor),
            'Fatura ' || cc.nome || ' (' || f.mes_referencia || ')'
       FROM faturas f
       JOIN cartoes_contas cc ON cc.id = f.cartao_conta_id
       JOIN parcelas_com_caixa p ON p.fatura_id = f.id
      WHERE cc.conta_debito_id = $1 AND f.data_vencimento > $2 AND f.data_vencimento <= $3
      GROUP BY f.id, f.data_vencimento, f.mes_referencia, cc.nome
     HAVING SUM(p.valor) <> 0
      ORDER BY 4, 2`,
    [contaId, de, ate]
  );
  return rows.map((r) => ({ tipo: r.tipo, id: r.id, parcela: r.parcela, data: r.data, c: centavos(r.valor), descricao: r.descricao }));
}

/**
 * Saldo da carteira: o valor na mão, mais o que tem data posterior a ele (até
 * `hoje`), mais o que é do mesmo dia e foi lançado depois de ele ser informado:
 * receitas, despesas, saques e depósitos.
 */
export async function saldoPeloLancado(
  db: Consulta,
  contaId: number,
  base: { saldo: number; data: string },
  hoje: string
): Promise<number> {
  const depois = base.data < hoje ? soma(await lancamentosDaConta(db, contaId, base.data, hoje)) : 0;
  const { rows } = await db.query(
    `SELECT COALESCE(SUM(v.valor), 0) AS valor
       FROM (SELECT r.valor_liquido AS valor
               FROM receitas r JOIN cartoes_contas cc ON cc.id = r.conta_destino_id
              WHERE cc.id = $1 AND r.data = $2 AND r.created_at > cc.saldo_base_em
             UNION ALL
             SELECT -p.valor
               FROM parcelas_com_caixa p
               JOIN compras c ON c.id = p.compra_id
               JOIN cartoes_contas cc ON cc.id = p.cartao_conta_id
              WHERE cc.id = $1 AND p.data_propria = $2 AND c.created_at > cc.saldo_base_em
             UNION ALL
             SELECT t.valor
               FROM transferencias_por_conta t
               JOIN transferencias tr ON tr.id = t.transferencia_id
               JOIN cartoes_contas cc ON cc.id = t.cartao_conta_id
              WHERE cc.id = $1 AND t.data = $2 AND tr.created_at > cc.saldo_base_em) v`,
    [contaId, base.data]
  );
  return reais(centavos(base.saldo) + depois + centavos(rows[0].valor));
}

type Linha = {
  id: number;
  data: string;
  c: number;
  descricao: string;
  acao: string | null;
  // as despesas ligadas à linha (P6: pode ser mais de uma)
  compras: { id: number; parcela: number | null }[];
  receitaId: number | null;
  motivo: string | null;
  deAcerto: boolean;
  transferenciaId: number | null;
};

/** Linhas do extrato no período, mais as de fora ligadas a um lançamento de dentro. */
async function linhasDaConta(db: Consulta, contaId: number, de: string, ate: string, lancamentos: Lancamento[]): Promise<Linha[]> {
  const compras = lancamentos.filter((l) => l.tipo === 'compra').map((l) => l.id);
  const receitas = lancamentos.filter((l) => l.tipo === 'receita').map((l) => l.id);
  const transferencias = lancamentos.filter((l) => l.tipo === 'transferencia').map((l) => l.id);
  const { rows } = await db.query(
    `SELECT id, data_lancamento::text AS data, valor, COALESCE(contraparte, descricao) AS descricao, descricao AS texto,
            acao,
            (SELECT COALESCE(json_agg(json_build_object('id', mc.compra_id, 'parcela', mc.compra_parcela) ORDER BY mc.ordem), '[]')
               FROM movimento_compras mc WHERE mc.movimento_id = movimentos_bancarios.id) AS compras,
            receita_id, motivo_sem_lancamento, acerto_pagamento_id, transferencia_id
       FROM movimentos_bancarios
      WHERE cartao_conta_id = $1
        AND ((data_lancamento > $2 AND data_lancamento <= $3) OR EXISTS (SELECT 1 FROM movimento_compras mc WHERE mc.movimento_id = movimentos_bancarios.id AND mc.compra_id = ANY($4::int[])) OR receita_id = ANY($5::int[]) OR transferencia_id = ANY($6::int[]))
      ORDER BY data_lancamento, id`,
    [contaId, de, ate, compras, receitas, transferencias]
  );
  return rows.map((r) => ({
    id: r.id,
    data: r.data,
    c: centavos(r.valor),
    descricao: r.descricao,
    acao: ehPagamentoDeFatura({ acao: r.acao, descricao: r.texto }) ? 'fatura' : r.acao,
    compras: r.compras,
    receitaId: r.receita_id,
    motivo: r.motivo_sem_lancamento,
    deAcerto: r.acerto_pagamento_id !== null,
    transferenciaId: r.transferencia_id,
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

async function ultimoAjuste(db: Consulta, contaId: number): Promise<Ajuste | null> {
  const { rows } = await db.query(
    `SELECT a.id, a.saldo_anterior, a.data_anterior::text AS data_anterior, a.saldo_novo, a.data_nova::text AS data_nova,
            p.nome AS feito_por_nome, a.created_at,
            (cc.saldo_base = a.saldo_novo AND cc.saldo_base_data = a.data_nova) AS vigente
       FROM ajustes_saldo_base a
       JOIN cartoes_contas cc ON cc.id = a.cartao_conta_id
       LEFT JOIN pessoas p ON p.id = a.feito_por_id
      WHERE a.cartao_conta_id = $1 AND a.desfeito_em IS NULL AND a.opcao <> 'carteira'
      ORDER BY a.id DESC LIMIT 1`,
    [contaId]
  );
  const a = rows[0];
  if (!a) return null;
  return {
    id: a.id,
    saldo_anterior: a.saldo_anterior === null ? null : Number(a.saldo_anterior),
    data_anterior: a.data_anterior,
    saldo_novo: Number(a.saldo_novo),
    data_nova: a.data_nova,
    feito_por_nome: a.feito_por_nome,
    criado_em: new Date(a.created_at).toISOString(),
    pode_desfazer: a.vigente === true,
  };
}

/** As correções que fazem sentido: começar no primeiro saldo do extrato, ou acertar no dia conferido. */
async function opcoesDeAcerto(
  db: Consulta,
  contaId: number,
  base: { data: string; centavos: number } | null,
  informado: SaldoInformado,
  inicio: SaldoInformado | null
): Promise<OpcaoDeAcerto[]> {
  const candidatas: [Opcao, SaldoInformado][] = [];
  if (inicio && inicio.data < informado.data) candidatas.push(['inicio_extrato', inicio]);
  candidatas.push(['dia_conferido', informado]);

  const opcoes: OpcaoDeAcerto[] = [];
  for (const [opcao, s] of candidatas) {
    if (base && base.data === s.data && base.centavos === s.centavos) continue;
    const depois = s.data < informado.data ? soma(await lancamentosDaConta(db, contaId, s.data, informado.data)) : 0;
    opcoes.push({ opcao, data: s.data, saldo: reais(s.centavos), diferenca_depois: reais(informado.centavos - s.centavos - depois) });
  }
  return opcoes;
}

export async function conferirSaldo(
  db: Consulta,
  contaId: number,
  informado: { data: string; centavos: number },
  hoje: string,
  // o primeiro saldo do extrato que está sendo revisado, quando há
  inicio: SaldoInformado | null = null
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
    no_inicio: null,
    opcoes_de_acerto: [],
    ultimo_ajuste: await ultimoAjuste(db, contaId),
  };
  const partida = base === null ? null : { data: base, centavos: centavos(conta.saldo_base) };
  const semComparar = async (situacao: Conferencia['situacao']) => ({
    ...vazia,
    situacao,
    opcoes_de_acerto: await opcoesDeAcerto(db, contaId, partida, informado, inicio),
  });
  if (base === null) return semComparar('sem_saldo_base');
  // o saldo-base vale no fim do dia dele: antes disso não há o que comparar
  if (informado.data < base) return semComparar('antes_do_saldo_base');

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
    if (l.compras.length > 0 || l.receitaId !== null || l.deAcerto || l.transferenciaId !== null) ligadas.push(l);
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
        (l.deAcerto
          ? x.tipo === 'acerto' && x.id === l.id
          : l.transferenciaId !== null
          ? x.tipo === 'transferencia' && x.id === l.transferenciaId
          : l.receitaId !== null
          ? x.tipo === 'receita' && x.id === l.receitaId
          : x.tipo === 'compra' && l.compras.some((c) => c.id === x.id && (c.parcela === null || x.parcela === c.parcela)))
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

  const noInicio = inicio && inicio.data >= base && inicio.data < informado.data
    ? { data: inicio.data, banco: reais(inicio.centavos), tenencia: reais(tenenciaEm(inicio.data)), diferenca: reais(inicio.centavos - tenenciaEm(inicio.data)) }
    : null;

  return {
    ...vazia,
    no_inicio: noInicio,
    opcoes_de_acerto: diferenca === 0 ? [] : await opcoesDeAcerto(db, contaId, partida, informado, inicio),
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

export class ErroAjuste extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

/** Troca o saldo de partida pelo saldo do banco numa data, guardando o anterior. Quem chama abre a transação. */
export async function corrigirSaldoBase(
  db: Consulta,
  pessoaId: number,
  contaId: number,
  novo: { opcao: Opcao; data: string; centavos: number }
): Promise<void> {
  const { rows } = await db.query(
    'SELECT saldo_base, saldo_base_data::text AS saldo_base_data FROM cartoes_contas WHERE id = $1 FOR UPDATE',
    [contaId]
  );
  const antes = rows[0];
  if (!antes) throw new ErroAjuste(404, 'Conta não encontrada');
  const base: string | null = antes.saldo_base === null ? null : antes.saldo_base_data;
  if (base === novo.data && centavos(antes.saldo_base) === novo.centavos) {
    throw new ErroAjuste(409, 'O saldo de partida já é esse.');
  }
  const calculado = base !== null && novo.data >= base
    ? centavos(antes.saldo_base) + soma(await lancamentosDaConta(db, contaId, base, novo.data))
    : null;

  await db.query(
    `INSERT INTO ajustes_saldo_base
       (cartao_conta_id, opcao, saldo_anterior, data_anterior, saldo_novo, data_nova, saldo_calculado, feito_por_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [contaId, novo.opcao, antes.saldo_base, antes.saldo_base_data, reais(novo.centavos), novo.data, calculado === null ? null : reais(calculado), pessoaId]
  );
  await db.query('UPDATE cartoes_contas SET saldo_base = $2, saldo_base_data = $3 WHERE id = $1', [contaId, reais(novo.centavos), novo.data]);
}

export type AjusteDaCarteira = {
  id: number;
  valor_anterior: number | null;
  valor_novo: number;
  /** O que o Tenência esperava na mão naquela hora (nulo se não havia valor informado). */
  esperado: number | null;
  /** valor_novo - esperado: positivo sobrou, negativo faltou. */
  diferenca: number | null;
  feito_por_nome: string | null;
  criado_em: string;
};

/**
 * Registra a correção do valor na mão da carteira, antes de gravar o novo valor.
 * Chame com a linha da carteira travada (FOR UPDATE), na mesma transação do UPDATE.
 */
export async function registrarAjusteDaCarteira(
  db: Consulta,
  pessoaId: number,
  contaId: number,
  novo: { saldo: number; data: string },
  hoje: string
): Promise<void> {
  const { rows } = await db.query(
    'SELECT saldo_base, saldo_base_data::text AS saldo_base_data FROM cartoes_contas WHERE id = $1 FOR UPDATE',
    [contaId]
  );
  const antes = rows[0];
  if (!antes) return;
  const tinha = antes.saldo_base !== null && antes.saldo_base_data !== null;
  const esperado = tinha
    ? await saldoPeloLancado(db, contaId, { saldo: Number(antes.saldo_base), data: antes.saldo_base_data }, hoje)
    : null;
  await db.query(
    `INSERT INTO ajustes_saldo_base
       (cartao_conta_id, opcao, saldo_anterior, data_anterior, saldo_novo, data_nova, saldo_calculado, feito_por_id)
     VALUES ($1, 'carteira', $2, $3, $4, $5, $6, $7)`,
    [contaId, antes.saldo_base, antes.saldo_base_data, novo.saldo, novo.data, esperado, pessoaId]
  );
}

/** As últimas correções do valor na mão, da mais nova para a mais antiga. */
export async function ajustesDaCarteira(db: Consulta, contaId: number, limite = 50): Promise<AjusteDaCarteira[]> {
  const { rows } = await db.query(
    `SELECT a.id, a.saldo_anterior, a.saldo_novo, a.saldo_calculado, p.nome AS feito_por_nome, a.created_at
       FROM ajustes_saldo_base a
       LEFT JOIN pessoas p ON p.id = a.feito_por_id
      WHERE a.cartao_conta_id = $1 AND a.opcao = 'carteira'
      ORDER BY a.id DESC LIMIT $2`,
    [contaId, limite]
  );
  return rows.map((a) => {
    const esperado = a.saldo_calculado === null ? null : Number(a.saldo_calculado);
    const novo = Number(a.saldo_novo);
    return {
      id: a.id,
      valor_anterior: a.saldo_anterior === null ? null : Number(a.saldo_anterior),
      valor_novo: novo,
      esperado,
      diferenca: esperado === null ? null : reais(centavos(novo) - centavos(esperado)),
      feito_por_nome: a.feito_por_nome,
      criado_em: new Date(a.created_at).toISOString(),
    };
  });
}

/** Volta ao saldo de partida anterior à última correção ainda vigente. */
export async function desfazerCorrecao(db: Consulta, pessoaId: number, contaId: number, ajusteId: number): Promise<void> {
  await db.query('SELECT id FROM cartoes_contas WHERE id = $1 FOR UPDATE', [contaId]);
  const ultimo = await ultimoAjuste(db, contaId);
  if (!ultimo || ultimo.id !== ajusteId) throw new ErroAjuste(409, 'Só dá para desfazer a última correção. Atualize a tela.');
  if (!ultimo.pode_desfazer) throw new ErroAjuste(409, 'O saldo de partida foi alterado depois dessa correção.');
  await db.query('UPDATE cartoes_contas SET saldo_base = $2, saldo_base_data = $3 WHERE id = $1', [contaId, ultimo.saldo_anterior, ultimo.data_anterior]);
  await db.query('UPDATE ajustes_saldo_base SET desfeito_em = now(), desfeito_por_id = $2 WHERE id = $1', [ajusteId, pessoaId]);
}
