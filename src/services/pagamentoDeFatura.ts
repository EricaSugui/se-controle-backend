// Pagamento de fatura ligado à fatura que ele paga (entrega 1, parte A). A saída da
// conta marcada "pagamento de fatura" aponta a fatura do Tenência
// (movimentos_bancarios.fatura_paga_id); a fatura soma as saídas até o total.
// Plano: se-controle-workspace, docs/planos/pagamento-de-fatura-unido.md.

import { temDespesaSql } from './extrato/vinculos';

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/** Vencimento até 10 dias antes da saída (pagamento atrasado) e até 40 depois (antecipado, antes do fechamento). */
export const DIAS_ANTES_DO_VENCIMENTO = 40;
export const DIAS_DEPOIS_DO_VENCIMENTO = 10;
/** Diferença de centavos não muda a situação. */
const TOLERANCIA = 0.1;

export type SituacaoDaFatura = 'aberta' | 'paga_em_parte' | 'paga' | 'parcelada' | 'paga_a_mais';

export type PagamentoLigado = {
  movimento_id: number;
  data: string;
  conta_id: number;
  conta_nome: string;
  valor: number;
  tipo: 'pagamento' | 'entrada';
};

export type ResumoDaFatura = {
  fatura_id: number;
  total: number;
  /** Saídas ligadas como pagamento. */
  pago: number;
  /** Entrada do parcelamento: a saída ligada à dívida, ou a prevista enquanto não chega. */
  entrada: number;
  /** Valor financiado do parcelamento da fatura. */
  financiado: number;
  falta: number;
  sobra: number;
  situacao: SituacaoDaFatura;
  pagamentos: PagamentoLigado[];
};

export type FaturaCandidata = {
  fatura_id: number;
  cartao_conta_id: number;
  cartao_nome: string;
  mes_referencia: string;
  data_vencimento: string;
  total: number;
  /** O que falta pagar sem contar a própria linha. */
  falta: number;
  situacao: SituacaoDaFatura;
  /** O nome do cartão aparece na descrição da linha. */
  pelo_nome: boolean;
  /** O valor da linha é exatamente o que falta pagar. */
  valor_igual: boolean;
};

const centavos = (v: number) => Math.round(v * 100);
const reais = (c: number) => c / 100;

export function situacaoDe(total: number, pago: number, entrada: number, financiado: number): Pick<ResumoDaFatura, 'falta' | 'sobra' | 'situacao'> {
  const quitado = pago + entrada + financiado;
  const falta = Math.max(0, reais(centavos(total - quitado)));
  const sobra = Math.max(0, reais(centavos(quitado - total)));
  let situacao: SituacaoDaFatura;
  if (financiado > 0 && quitado >= total - TOLERANCIA) situacao = 'parcelada';
  else if (pago + entrada <= 0) situacao = 'aberta';
  else if (quitado > total + TOLERANCIA) situacao = 'paga_a_mais';
  else if (quitado >= total - TOLERANCIA) situacao = 'paga';
  else situacao = 'paga_em_parte';
  return {
    falta: falta <= TOLERANCIA ? 0 : falta,
    sobra: sobra <= TOLERANCIA ? 0 : sobra,
    situacao,
  };
}

/** Situação de cada fatura, com os pagamentos ligados. */
export async function resumirFaturas(db: Consulta, faturaIds: number[]): Promise<Map<number, ResumoDaFatura>> {
  const resumos = new Map<number, ResumoDaFatura>();
  if (faturaIds.length === 0) return resumos;
  const { rows: faturas } = await db.query(
    `SELECT f.id,
            COALESCE((SELECT sum(p.valor) FROM parcelas_com_caixa p WHERE p.fatura_id = f.id), 0) AS total,
            COALESCE((SELECT sum(d.principal) FROM dividas d WHERE d.fatura_id = f.id AND d.tipo = 'fatura'), 0) AS financiado,
            COALESCE((SELECT sum(d.entrada) FROM dividas d WHERE d.fatura_id = f.id AND d.tipo = 'fatura'), 0) AS entrada_prevista
       FROM faturas f WHERE f.id = ANY($1::int[])`,
    [faturaIds]
  );
  // na conta (valor < 0): o crédito do cartão ligado é a outra ponta do mesmo dinheiro e não soma
  const { rows: linhas } = await db.query(
    `SELECT mb.id AS movimento_id, mb.data_lancamento::text AS data, cc.id AS conta_id, cc.nome AS conta_nome, -mb.valor AS valor,
            COALESCE(mb.fatura_paga_id, d.fatura_id) AS fatura_id,
            CASE WHEN mb.fatura_paga_id IS NOT NULL THEN 'pagamento' ELSE 'entrada' END AS tipo
       FROM movimentos_bancarios mb
       JOIN cartoes_contas cc ON cc.id = mb.cartao_conta_id
       LEFT JOIN dividas d ON d.id = mb.divida_id AND mb.divida_entrada AND d.tipo = 'fatura'
      WHERE mb.valor < 0 AND cc.tipo <> 'credito'
        AND (mb.fatura_paga_id = ANY($1::int[]) OR d.fatura_id = ANY($1::int[]))
      ORDER BY mb.data_lancamento, mb.id`,
    [faturaIds]
  );
  for (const f of faturas) {
    const pagamentos: PagamentoLigado[] = linhas
      .filter((l) => l.fatura_id === f.id)
      .map((l) => ({ movimento_id: l.movimento_id, data: l.data, conta_id: l.conta_id, conta_nome: l.conta_nome, valor: Number(l.valor), tipo: l.tipo }));
    const soma = (tipo: PagamentoLigado['tipo']) => reais(pagamentos.filter((p) => p.tipo === tipo).reduce((s, p) => s + centavos(p.valor), 0));
    const total = Number(f.total);
    const financiado = Number(f.financiado);
    const pago = soma('pagamento');
    const entradaPaga = soma('entrada');
    // a entrada prevista vale enquanto a saída dela não chega (nem como entrada da dívida, nem como pagamento do mesmo valor)
    const prevista = Number(f.entrada_prevista);
    const entradaComoPagamento = prevista > 0 && pagamentos.some((p) => p.tipo === 'pagamento' && centavos(p.valor) === centavos(prevista));
    const entrada = entradaPaga > 0 ? entradaPaga : entradaComoPagamento ? 0 : prevista;
    resumos.set(f.id, { fatura_id: f.id, total, pago, entrada, financiado, ...situacaoDe(total, pago, entrada, financiado), pagamentos });
  }
  return resumos;
}

// ---------------------------------------------------------------------------
// O nome do cartão na descrição da linha
// ---------------------------------------------------------------------------

function semAcento(texto: string | null | undefined): string {
  return (texto ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
}

const palavras = (texto: string | null | undefined) =>
  semAcento(texto).replace(/[^A-Z ]/g, ' ').split(/\s+/).filter((p) => p.length > 0);

/** O que o banco escreve em volta do nome do cartão. */
const DA_ACAO = new Set([
  'FATURA', 'PAGA', 'PAGAMENTO', 'PAG', 'DE', 'DO', 'DA', 'CARTAO', 'BOLETO', 'PIX', 'QRS', 'QR', 'CREDITO', 'ENTR', 'ENTRADA',
  'PARC', 'PARCELAMENTO', 'EFETUADO', 'RECEBIDO', 'VIA', 'CONTA', 'COM', 'DEBITO', 'EM',
]);
/** Palavras do nome do cartão que não o distinguem. */
const GENERICAS = new Set(['CARTAO', 'CREDITO', 'ANTIGO', 'NOVO', 'VIRTUAL', 'FISICO', 'ADICIONAL', 'TITULAR']);

const palavrasDoCartao = (nome: string) => palavras(nome).filter((p) => p.length >= 3 && !GENERICAS.has(p));

function combina(doCartao: string, daLinha: string): boolean {
  if (doCartao === daLinha) return true;
  // o extrato corta a descrição ("UNICLAS"); prefixo vale a partir de 4 letras
  const [curta, longa] = doCartao.length <= daLinha.length ? [doCartao, daLinha] : [daLinha, doCartao];
  return curta.length >= 4 && longa.startsWith(curta);
}

/**
 * Cartões (ids) cujo nome aparece na descrição. Só valem as palavras que
 * distinguem o cartão dos outros da titular ("Itaú" em três cartões do Itaú não
 * aponta nenhum). A sigla também vale: "Pão de Açúcar" → "PDA".
 */
export function cartoesPeloNome(descricao: string | null, cartoes: { id: number; nome: string }[]): Set<number> {
  const todas = palavras(descricao);
  let inicio = 0;
  while (inicio < todas.length && DA_ACAO.has(todas[inicio])) inicio++;
  const resto = todas.slice(inicio);
  const daLinha = resto.filter((p) => !DA_ACAO.has(p));
  const sigla = resto.map((p) => p[0]).join('');

  const porCartao = cartoes.map((c) => ({ id: c.id, palavras: palavrasDoCartao(c.nome) }));
  const achados = new Set<number>();
  for (const c of porCartao) {
    const distintas = c.palavras.filter((p) => !porCartao.some((o) => o.id !== c.id && o.palavras.some((q) => combina(p, q))));
    if (distintas.some((p) => daLinha.some((l) => combina(p, l)) || (p.length >= 3 && p === sigla))) achados.add(c.id);
  }
  return achados;
}

// ---------------------------------------------------------------------------
// Candidatas e sugestão
// ---------------------------------------------------------------------------

export type LinhaDePagamento = {
  id: number;
  data_lancamento: string;
  valor: number | string;
  descricao: string | null;
  titular_id: number;
  fatura_paga_id?: number | null;
  /** Só as faturas deste cartão (o crédito no cartão, ou o par com ele). */
  so_cartao_id?: number | null;
};

const somarDias = (data: string, dias: number) =>
  new Date(Date.parse(`${data}T00:00:00Z`) + dias * 86400000).toISOString().slice(0, 10);

/**
 * Faturas que cada linha pode ter pago, das que vencem perto, nos cartões de
 * crédito da titular da conta, na ordem de preferência: o cartão nomeado na
 * descrição, o valor igual ao que falta, a fatura ainda não quitada, o
 * vencimento mais perto. `sugerida` só quando a escolha é clara.
 */
export async function faturasCandidatas(
  db: Consulta,
  linhas: LinhaDePagamento[]
): Promise<Map<number, { candidatas: FaturaCandidata[]; sugerida: number | null }>> {
  const porLinha = new Map<number, { candidatas: FaturaCandidata[]; sugerida: number | null }>();
  if (linhas.length === 0) return porLinha;
  const titulares = [...new Set(linhas.map((l) => l.titular_id))];
  const datas = linhas.map((l) => l.data_lancamento).sort();
  const { rows: cartoes } = await db.query(
    `SELECT id, nome, titular_id FROM cartoes_contas WHERE tipo = 'credito' AND titular_id = ANY($1::int[])`,
    [titulares]
  );
  const { rows: faturas } = await db.query(
    `SELECT f.id, f.cartao_conta_id, f.mes_referencia, f.data_vencimento::text AS data_vencimento, cc.titular_id
       FROM faturas f JOIN cartoes_contas cc ON cc.id = f.cartao_conta_id
      WHERE cc.tipo = 'credito' AND cc.titular_id = ANY($1::int[])
        AND f.data_vencimento BETWEEN $2::date AND $3::date`,
    [titulares, somarDias(datas[0], -DIAS_DEPOIS_DO_VENCIMENTO), somarDias(datas[datas.length - 1], DIAS_ANTES_DO_VENCIMENTO)]
  );
  const resumos = await resumirFaturas(db, faturas.map((f) => f.id));
  const nomes = new Map(cartoes.map((c) => [c.id, c.nome]));

  for (const linha of linhas) {
    const valor = centavos(Math.abs(Number(linha.valor)));
    const de = somarDias(linha.data_lancamento, -DIAS_DEPOIS_DO_VENCIMENTO);
    const ate = somarDias(linha.data_lancamento, DIAS_ANTES_DO_VENCIMENTO);
    const peloNome = cartoesPeloNome(linha.descricao, cartoes.filter((c) => c.titular_id === linha.titular_id));
    const candidatas: FaturaCandidata[] = faturas
      .filter((f) => f.titular_id === linha.titular_id && f.data_vencimento >= de && f.data_vencimento <= ate)
      .filter((f) => !linha.so_cartao_id || f.cartao_conta_id === linha.so_cartao_id)
      .map((f) => {
        const r = resumos.get(f.id)!;
        // a própria linha, se já ligada a esta fatura, não conta no que falta
        const pago = linha.fatura_paga_id === f.id ? reais(centavos(r.pago) - valor) : r.pago;
        const s = situacaoDe(r.total, pago, r.entrada, r.financiado);
        return {
          fatura_id: f.id,
          cartao_conta_id: f.cartao_conta_id,
          cartao_nome: nomes.get(f.cartao_conta_id) ?? '',
          mes_referencia: f.mes_referencia,
          data_vencimento: f.data_vencimento,
          total: r.total,
          falta: s.falta,
          situacao: s.situacao,
          pelo_nome: peloNome.has(f.cartao_conta_id),
          valor_igual: s.falta > 0 && centavos(s.falta) === valor,
        };
      });
    const quitada = (c: FaturaCandidata) => c.falta === 0 && c.total > 0;
    candidatas.sort(
      (a, b) =>
        Number(b.pelo_nome) - Number(a.pelo_nome) ||
        Number(b.valor_igual) - Number(a.valor_igual) ||
        Number(quitada(a)) - Number(quitada(b)) ||
        a.data_vencimento.localeCompare(b.data_vencimento)
    );
    let sugerida: number | null = null;
    if (peloNome.size === 1) {
      sugerida = candidatas.find((c) => c.pelo_nome)?.fatura_id ?? null;
    } else if (peloNome.size === 0) {
      const iguais = candidatas.filter((c) => c.valor_igual);
      if (iguais.length === 1) sugerida = iguais[0].fatura_id;
    }
    porLinha.set(linha.id, { candidatas, sugerida });
  }
  return porLinha;
}

export class ErroPagamentoDeFatura extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

/**
 * A fatura que a linha pode pagar: na saída de conta, fatura de um cartão de
 * crédito da mesma titular; no crédito "pagamento" do cartão, fatura do próprio
 * cartão. `soCartaoId`: a linha faz par com o crédito desse cartão.
 */
export async function validarFaturaParaLinha(
  db: Consulta,
  linha: { valor: number | string; conta_tipo: string; titular_id: number; cartao_conta_id?: number },
  faturaId: unknown,
  soCartaoId: number | null = null
): Promise<number> {
  if (!Number.isInteger(faturaId) || (faturaId as number) < 1) throw new ErroPagamentoDeFatura(400, 'fatura_id inválido');
  const credito = linha.conta_tipo === 'credito';
  if (credito ? Number(linha.valor) <= 0 : Number(linha.valor) >= 0) {
    throw new ErroPagamentoDeFatura(400, 'Só a saída de uma conta, ou o crédito do pagamento no cartão, se liga à fatura paga.');
  }
  const cartao = credito ? linha.cartao_conta_id ?? null : soCartaoId;
  const { rows } = await db.query(
    `SELECT f.id FROM faturas f JOIN cartoes_contas cc ON cc.id = f.cartao_conta_id
      WHERE f.id = $1 AND cc.tipo = 'credito' AND cc.titular_id = $2 AND ($3::int IS NULL OR cc.id = $3)`,
    [faturaId, linha.titular_id, cartao]
  );
  if (rows.length === 0) {
    throw new ErroPagamentoDeFatura(
      cartao !== null ? 400 : 404,
      cartao !== null ? 'A fatura precisa ser do cartão em que o pagamento entrou.' : 'Fatura não encontrada entre os cartões da titular da conta.'
    );
  }
  return faturaId as number;
}

/** Aviso depois de ligar: a fatura passou do total. */
export async function avisoDaFatura(db: Consulta, faturaId: number): Promise<string[]> {
  const r = (await resumirFaturas(db, [faturaId])).get(faturaId);
  if (!r || r.situacao !== 'paga_a_mais') return [];
  const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  return [`Com este pagamento, a fatura fica paga a mais: sobra ${brl(r.sobra)}.`];
}

/**
 * Saídas marcadas como pagamento de fatura e ainda sem fatura, nas contas da
 * titular, perto do vencimento: as que a pessoa pode ligar à mão pela tela da fatura.
 */
export async function pagamentosParaLigar(db: Consulta, faturaId: number) {
  const { rows: fs } = await db.query(
    `SELECT f.id, f.data_vencimento::text AS data_vencimento, cc.titular_id, cc.id AS cartao_id
       FROM faturas f JOIN cartoes_contas cc ON cc.id = f.cartao_conta_id WHERE f.id = $1`,
    [faturaId]
  );
  const fatura = fs[0];
  const { rows } = await db.query(
    `SELECT mb.id AS movimento_id, mb.data_lancamento::text AS data, mb.valor, mb.descricao, cc.id AS conta_id, cc.nome AS conta_nome
       FROM movimentos_bancarios mb JOIN cartoes_contas cc ON cc.id = mb.cartao_conta_id
      WHERE cc.titular_id = $1 AND cc.tipo <> 'credito' AND mb.valor < 0
        AND mb.motivo_sem_lancamento = 'fatura' AND mb.fatura_paga_id IS NULL
        AND mb.data_lancamento BETWEEN $2::date AND $3::date`,
    [fatura.titular_id, somarDias(fatura.data_vencimento, -DIAS_ANTES_DO_VENCIMENTO), somarDias(fatura.data_vencimento, DIAS_DEPOIS_DO_VENCIMENTO)]
  );
  const { rows: cartoes } = await db.query(`SELECT id, nome FROM cartoes_contas WHERE tipo = 'credito' AND titular_id = $1`, [fatura.titular_id]);
  const falta = (await resumirFaturas(db, [faturaId])).get(faturaId)!.falta;
  return rows
    .map((r) => ({
      movimento_id: r.movimento_id,
      data: r.data,
      valor: -Number(r.valor),
      descricao: r.descricao,
      conta_id: r.conta_id,
      conta_nome: r.conta_nome,
      pelo_nome: cartoesPeloNome(r.descricao, cartoes).has(fatura.cartao_id),
      valor_igual: falta > 0 && centavos(-Number(r.valor)) === centavos(falta),
    }))
    .sort(
      (a, b) =>
        Number(b.pelo_nome) - Number(a.pelo_nome) ||
        Number(b.valor_igual) - Number(a.valor_igual) ||
        Math.abs(Date.parse(a.data) - Date.parse(fatura.data_vencimento)) - Math.abs(Date.parse(b.data) - Date.parse(fatura.data_vencimento))
    );
}

// ---------------------------------------------------------------------------
// Par com o cartão (entrega 3, parte B): a saída da conta e o crédito
// "PAGAMENTO" na fatura do cartão são as duas pontas do mesmo dinheiro.
// ---------------------------------------------------------------------------

/** Dias entre a saída e o crédito: o banco pode lançar o crédito antes ou depois. */
export const JANELA_DO_PAR = 5;

export type ParDeFatura = {
  movimento_id: number;
  conta_id: number;
  conta_nome: string;
  /** A outra ponta é crédito no cartão (true) ou saída na conta (false). */
  no_cartao: boolean;
  data: string;
  /** Com sinal, como na outra linha. */
  valor: number;
  descricao: string;
  /** A outra ponta já está marcada como pagamento de fatura. */
  ja_marcada: boolean;
  fatura_paga_id: number | null;
  dias_de_diferenca: number;
  /** Cada uma das duas linhas só tem a outra como par. */
  unico: boolean;
};

/**
 * A linha pode fazer par: pendente ou marcada só como pagamento de fatura; no
 * cartão, o crédito de pagamento (não o do parcelamento) ainda sem par; na conta,
 * a saída que nenhum crédito espelha.
 */
const podeFazerPar = (a: string, tipo: string) => `(
  ${a}.receita_id IS NULL AND ${a}.acerto_pagamento_id IS NULL AND ${a}.transferencia_id IS NULL AND ${a}.divida_id IS NULL
  AND NOT ${temDespesaSql(a)}
  AND (${a}.motivo_sem_lancamento IS NULL OR ${a}.motivo_sem_lancamento = 'fatura')
  AND CASE WHEN ${tipo} = 'credito'
    THEN ${a}.valor > 0 AND ${a}.par_pagamento_id IS NULL
         AND upper(ltrim(${a}.descricao)) ~ '^PAGAMENTO' AND upper(${a}.descricao) !~ 'PARCELAMENT'
    ELSE ${a}.valor < 0 AND ${tipo} <> 'dinheiro'
         AND NOT EXISTS (SELECT 1 FROM movimentos_bancarios par_ WHERE par_.par_pagamento_id = ${a}.id)
  END)`;

/** As linhas da outra ponta (mesmo valor, sentido contrário, até 5 dias, mesma titular) de cada linha. */
export async function paresDeFatura(db: Consulta, ids: number[]): Promise<Map<number, ParDeFatura[]>> {
  const porLinha = new Map<number, ParDeFatura[]>();
  if (ids.length === 0) return porLinha;
  const { rows } = await db.query(
    `SELECT l.id AS linha_id, o.id AS movimento_id, oc.id AS conta_id, oc.nome AS conta_nome, oc.tipo = 'credito' AS no_cartao,
            o.data_lancamento::text AS data, o.valor, o.descricao, o.motivo_sem_lancamento = 'fatura' AS ja_marcada,
            o.fatura_paga_id, abs(o.data_lancamento - l.data_lancamento) AS dias,
            (SELECT count(*) FROM movimentos_bancarios o2 JOIN cartoes_contas oc2 ON oc2.id = o2.cartao_conta_id
              WHERE oc2.titular_id = lc.titular_id AND (oc2.tipo = 'credito') = (oc.tipo = 'credito')
                AND o2.valor = o.valor AND abs(o2.data_lancamento - l.data_lancamento) <= $2
                AND ${podeFazerPar('o2', 'oc2.tipo')})::int AS da_linha,
            (SELECT count(*) FROM movimentos_bancarios l2 JOIN cartoes_contas lc2 ON lc2.id = l2.cartao_conta_id
              WHERE lc2.titular_id = lc.titular_id AND (lc2.tipo = 'credito') = (lc.tipo = 'credito')
                AND l2.valor = l.valor AND abs(l2.data_lancamento - o.data_lancamento) <= $2
                AND ${podeFazerPar('l2', 'lc2.tipo')})::int AS da_outra
       FROM movimentos_bancarios l
       JOIN cartoes_contas lc ON lc.id = l.cartao_conta_id
       JOIN cartoes_contas oc ON oc.titular_id = lc.titular_id AND (oc.tipo = 'credito') <> (lc.tipo = 'credito')
       JOIN movimentos_bancarios o ON o.cartao_conta_id = oc.id AND o.valor = -l.valor
                                  AND abs(o.data_lancamento - l.data_lancamento) <= $2
      WHERE l.id = ANY($1::int[]) AND ${podeFazerPar('l', 'lc.tipo')} AND ${podeFazerPar('o', 'oc.tipo')}
      ORDER BY abs(o.data_lancamento - l.data_lancamento), o.id`,
    [ids, JANELA_DO_PAR]
  );
  for (const r of rows) {
    const lista = porLinha.get(r.linha_id) ?? [];
    lista.push({
      movimento_id: r.movimento_id, conta_id: r.conta_id, conta_nome: r.conta_nome, no_cartao: r.no_cartao, data: r.data,
      valor: Number(r.valor), descricao: r.descricao, ja_marcada: r.ja_marcada === true, fatura_paga_id: r.fatura_paga_id ?? null,
      dias_de_diferenca: Number(r.dias), unico: r.da_linha === 1 && r.da_outra === 1,
    });
    porLinha.set(r.linha_id, lista);
  }
  return porLinha;
}

/**
 * A fatura das duas pontas: a informada (do cartão do crédito), a que uma delas já
 * tem (se for desse cartão) ou a mais provável do cartão. Nula se o cartão não
 * tiver fatura perto.
 */
export async function faturaDoPar(
  db: Consulta,
  saida: { id: number; data_lancamento: string; valor: number | string; descricao: string | null; titular_id: number; fatura_paga_id: number | null },
  credito: { cartao_conta_id: number; fatura_paga_id: number | null },
  informada: number | null | undefined
): Promise<number | null> {
  if (informada === null) return null;
  const { candidatas } = (await faturasCandidatas(db, [{ ...saida, so_cartao_id: credito.cartao_conta_id }])).get(saida.id)!;
  if (informada !== undefined) return informada;
  const doCartao = new Set(candidatas.map((c) => c.fatura_id));
  for (const id of [saida.fatura_paga_id, credito.fatura_paga_id]) if (id !== null && doCartao.has(id)) return id;
  if (credito.fatura_paga_id !== null) return credito.fatura_paga_id;
  return candidatas[0]?.fatura_id ?? null;
}
