// Cotação sugerida para lançar em outra moeda (P2b). Plano:
// se-controle-workspace, docs/planos/p2b-outra-moeda.md, seção 4.
//
// 1. Última confirmada: a compra (saída) ou a receita (entrada, P2b-2) mais
//    recente da casa, na mesma moeda, com a conversão confirmada. Já traz
//    IOF e spread.
// 2. PTAX (reserva): último boletim de fechamento do Banco Central, venda
//    para saída e compra para entrada. Não inclui IOF nem spread. A chamada
//    envia só moeda e datas.
// 3. Nenhuma: a pessoa digita o valor convertido.

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export type CotacaoSugerida = {
  cotacao: number | null;
  fonte: 'ultima_confirmada' | 'ptax' | null;
  data_referencia: string | null;
};

const ULTIMA_COMPRA = `
  SELECT c.data::text AS data, c.valor_original,
         (SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id) AS valor
    FROM compras c
   WHERE c.casa_id = $1 AND c.moeda_original = $2 AND c.conversao = 'confirmada' AND c.status = 'ativa'
   ORDER BY c.data DESC, c.id DESC
   LIMIT 1`;

const ULTIMA_RECEITA = `
  SELECT r.data::text AS data, r.valor_original, r.valor_liquido AS valor
    FROM receitas r
   WHERE r.casa_id = $1 AND r.moeda_original = $2 AND r.conversao = 'confirmada' AND r.data IS NOT NULL
   ORDER BY r.data DESC, r.id DESC
   LIMIT 1`;

export async function ultimaCotacaoConfirmada(
  db: Consulta,
  casaId: number,
  moeda: string,
  sentido: 'saida' | 'entrada' = 'saida'
): Promise<CotacaoSugerida | null> {
  const { rows } = await db.query(sentido === 'saida' ? ULTIMA_COMPRA : ULTIMA_RECEITA, [casaId, moeda]);
  const r = rows[0];
  if (!r || !Number(r.valor_original) || !Number(r.valor)) return null;
  return {
    // 6 casas: o iene vale uns R$ 0,035, e 4 casas já erravam ~0,1%
    cotacao: Math.round((Number(r.valor) / Number(r.valor_original)) * 1e6) / 1e6,
    fonte: 'ultima_confirmada',
    data_referencia: r.data,
  };
}

// ── PTAX ────────────────────────────────────────────────────────────────

const PTAX_URL = 'https://olinda.bcb.gov.br/olinda/servico/PTAX/versao/v1/odata/CotacaoMoedaPeriodo';
const CACHE_MS = 3 * 60 * 60 * 1000;
const cache = new Map<string, { em: number; valor: CotacaoSugerida | null }>();

/** "MM-DD-AAAA", o formato que a API do Banco Central pede. */
function dataBcb(d: Date): string {
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}-${d.getUTCFullYear()}`;
}

type BoletimPtax = { cotacaoCompra: number; cotacaoVenda: number; dataHoraCotacao: string; tipoBoletim: string };

/** Último fechamento nos boletins (o de hoje pode ainda não ter saído). */
export function ultimoFechamento(boletins: BoletimPtax[], sentido: 'saida' | 'entrada'): CotacaoSugerida | null {
  const fechamentos = boletins.filter((b) => b.tipoBoletim === 'Fechamento').sort((a, b) => a.dataHoraCotacao.localeCompare(b.dataHoraCotacao));
  const ultimo = fechamentos[fechamentos.length - 1];
  if (!ultimo) return null;
  return {
    // saída: a pessoa compra a moeda (venda do BC); entrada: vende (compra do BC)
    cotacao: sentido === 'saida' ? ultimo.cotacaoVenda : ultimo.cotacaoCompra,
    fonte: 'ptax',
    data_referencia: ultimo.dataHoraCotacao.slice(0, 10),
  };
}

export async function cotacaoPtax(
  moeda: string,
  sentido: 'saida' | 'entrada' = 'saida',
  hoje: Date = new Date(),
  buscar: typeof fetch = fetch
): Promise<CotacaoSugerida | null> {
  const chave = `${moeda}:${sentido}:${hoje.toISOString().slice(0, 10)}`;
  const guardado = cache.get(chave);
  if (guardado && Date.now() - guardado.em < CACHE_MS) return guardado.valor;

  const inicio = new Date(hoje.getTime() - 10 * 24 * 60 * 60 * 1000);
  const url =
    `${PTAX_URL}(moeda=@moeda,dataInicial=@dataInicial,dataFinalCotacao=@dataFinalCotacao)` +
    `?@moeda='${moeda}'&@dataInicial='${dataBcb(inicio)}'&@dataFinalCotacao='${dataBcb(hoje)}'` +
    `&$format=json&$select=cotacaoCompra,cotacaoVenda,dataHoraCotacao,tipoBoletim`;

  const controle = new AbortController();
  const limite = setTimeout(() => controle.abort(), 5000);
  try {
    const resposta = await buscar(url, { signal: controle.signal });
    if (!resposta.ok) return null;
    const corpo = (await resposta.json()) as { value?: BoletimPtax[] };
    const valor = ultimoFechamento(corpo.value ?? [], sentido);
    cache.set(chave, { em: Date.now(), valor });
    return valor;
  } catch {
    // serviço fora do ar ou lento: sem sugestão, a pessoa digita
    return null;
  } finally {
    clearTimeout(limite);
  }
}

export async function sugerirCotacao(
  db: Consulta,
  casaId: number,
  moeda: string,
  // casaMoeda: a PTAX só vale para casa em reais (o Banco Central publica as moedas contra o real)
  opcoes: { buscarPtax?: typeof cotacaoPtax; sentido?: 'saida' | 'entrada'; casaMoeda?: string } = {}
): Promise<CotacaoSugerida> {
  const sentido = opcoes.sentido ?? 'saida';
  const confirmada = await ultimaCotacaoConfirmada(db, casaId, moeda, sentido);
  if (confirmada) return confirmada;
  if ((opcoes.casaMoeda ?? 'BRL') !== 'BRL') return { cotacao: null, fonte: null, data_referencia: null };
  const ptax = await (opcoes.buscarPtax ?? cotacaoPtax)(moeda, sentido);
  return ptax ?? { cotacao: null, fonte: null, data_referencia: null };
}
