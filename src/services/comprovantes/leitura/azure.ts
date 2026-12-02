// Leitura de nota pela Azure Document Intelligence (modelo prebuilt de recibo). Fase 4.
// Plano: se-controle-workspace, docs/planos/ocr.md; guia: docs/ambiente/azure-ocr.md.
//
// Só devolve CANDIDATOS: total, data, estabelecimento e moeda. CPF/CNPJ do
// emitente, endereço e itens são ignorados de propósito (minimização, LGPD), e
// nada daqui é gravado: quem decide é a pessoa, no formulário "dados da nota".
//
// REST direto (sem SDK): envia o arquivo, espera o resultado e lê os campos.

export type CandidatosDaNota = {
  estabelecimento: string | null;
  data_documento: string | null; // AAAA-MM-DD
  valor: number | null;
  moeda: string | null; // BRL, USD, EUR, GBP ou JPY
};

export type Leitor = {
  ler(bytes: Buffer, tipoConteudo: string, locale?: string): Promise<CandidatosDaNota>;
};

const MOEDAS = ['BRL', 'USD', 'EUR', 'GBP', 'JPY'];

type Campo = {
  valueString?: string;
  valueDate?: string;
  valueNumber?: number;
  valueCurrency?: { amount?: number; currencyCode?: string };
  content?: string;
};

/** AAAA-MM-DD, ou null se a data não existe no calendário. */
function dataValida(ano: number, mes: number, dia: number): string | null {
  const d = new Date(Date.UTC(ano, mes - 1, dia));
  if (d.getUTCFullYear() !== ano || d.getUTCMonth() !== mes - 1 || d.getUTCDate() !== dia) return null;
  return d.toISOString().slice(0, 10);
}

/**
 * Data numérica como "05/12/2026": a ordem dia/mês é ambígua e a Azure pode escolher a errada
 * (visto em 02/12/2026). Resolve-se pelo que está escrito na nota (a moeda) e, sem ela, pelo país da
 * casa: dólar ou en-US é mês/dia; real, euro, libra ou pt-BR é dia/mês. Sem nenhum dos dois, ou se o
 * texto não for desse formato, devolve null e vale a leitura da Azure.
 */
export function dataPelaOrdem(texto: string, moeda: string | null, locale?: string): string | null {
  const m = texto.match(/(?<!\d)(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})(?!\d)/);
  if (!m) return null;
  const [a, b] = [Number(m[1]), Number(m[2])];
  const ano = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  const mesPrimeiro = moeda === 'USD' ? true : moeda && ['BRL', 'EUR', 'GBP'].includes(moeda) ? false : locale === 'en-US' ? true : locale === 'pt-BR' ? false : null;
  if (mesPrimeiro === null) return null;
  // se a ordem esperada não forma uma data (ex.: 25/11 numa nota em dólar), tenta a outra
  const [mes, dia] = mesPrimeiro ? [a, b] : [b, a];
  return dataValida(ano, mes, dia) ?? dataValida(ano, dia, mes);
}

/** Do JSON de resultado da Azure para os candidatos. Valida tudo: o que não bate vira null. */
export function candidatosDoResultado(resultado: any, locale?: string): CandidatosDaNota {
  const campos: Record<string, Campo> = resultado?.analyzeResult?.documents?.[0]?.fields ?? {};

  const nome = (campos.MerchantName?.valueString ?? campos.MerchantName?.content ?? '').replace(/\s+/g, ' ').trim();

  const dataBruta = campos.TransactionDate?.valueDate ?? '';
  const dataOk = /^\d{4}-\d{2}-\d{2}$/.test(dataBruta) && !Number.isNaN(Date.parse(dataBruta));

  const total = campos.Total;
  const amount = total?.valueCurrency?.amount ?? total?.valueNumber;
  const valor = typeof amount === 'number' && Number.isFinite(amount) && amount > 0 && amount < 1e10 ? Math.round(amount * 100) / 100 : null;

  const codigo = (total?.valueCurrency?.currencyCode ?? '').toUpperCase();

  const moeda = valor !== null && MOEDAS.includes(codigo) ? codigo : null;
  const peloTexto = dataPelaOrdem(campos.TransactionDate?.content ?? '', moeda, locale);

  return {
    estabelecimento: nome !== '' ? nome.slice(0, 255) : null,
    data_documento: peloTexto ?? (dataOk ? dataBruta : null),
    valor,
    moeda,
  };
}

export class ErroLeitura extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

type Config = { endpoint: string; chave: string; versaoDaApi?: string; buscar?: typeof fetch; esperaMs?: number; tentativas?: number };

/** No plano gratuito (F0) cada arquivo pode ter até 4 MB. */
export const TAMANHO_MAXIMO_DA_LEITURA = 4 * 1024 * 1024;

export function criarLeitorAzure(c: Config): Leitor {
  const buscar = c.buscar ?? fetch;
  const base = c.endpoint.replace(/\/+$/, '');
  const versao = c.versaoDaApi ?? '2024-11-30';
  // o plano gratuito limita as consultas: uma a cada 2 s não estoura
  const espera = c.esperaMs ?? 2000;
  const tentativas = c.tentativas ?? 30;

  return {
    async ler(bytes, tipoConteudo, locale) {
      if (bytes.length > TAMANHO_MAXIMO_DA_LEITURA) throw new ErroLeitura(413, 'A leitura automática aceita arquivos de até 4 MB. Preencha os dados à mão ou envie uma foto menor.');
      const query = `api-version=${encodeURIComponent(versao)}${locale ? `&locale=${encodeURIComponent(locale)}` : ''}`;
      const inicio = await buscar(`${base}/documentintelligence/documentModels/prebuilt-receipt:analyze?${query}`, {
        method: 'POST',
        headers: { 'Ocp-Apim-Subscription-Key': c.chave, 'Content-Type': tipoConteudo },
        body: new Uint8Array(bytes),
      });
      if (inicio.status === 429) throw new ErroLeitura(429, 'Limite de leituras do plano gratuito atingido. Tente mais tarde.');
      if (inicio.status === 401 || inicio.status === 403) throw new ErroLeitura(502, 'A chave da leitura de notas foi recusada.');
      if (inicio.status !== 202) throw new ErroLeitura(502, `A leitura da nota falhou (${inicio.status}).`);
      const operacao = inicio.headers.get('operation-location');
      if (!operacao) throw new ErroLeitura(502, 'A leitura da nota não devolveu o endereço do resultado.');

      for (let i = 0; i < tentativas; i++) {
        await new Promise((r) => setTimeout(r, espera));
        const r = await buscar(operacao, { headers: { 'Ocp-Apim-Subscription-Key': c.chave } });
        // consulta recusada por excesso: o resultado continua lá; espera e pergunta de novo
        if (r.status === 429) continue;
        if (!r.ok) throw new ErroLeitura(502, `A leitura da nota falhou (${r.status}).`);
        const corpo: any = await r.json();
        if (corpo.status === 'succeeded') return candidatosDoResultado(corpo, locale);
        if (corpo.status === 'failed') throw new ErroLeitura(422, 'Não foi possível ler esta nota.');
      }
      throw new ErroLeitura(504, 'A leitura da nota demorou demais. Tente de novo.');
    },
  };
}

/** O leitor configurado pelas variáveis, ou null (a leitura fica indisponível). */
export function leitorDoAmbiente(): Leitor | null {
  const endpoint = process.env.AZURE_DI_ENDPOINT;
  const chave = process.env.AZURE_DI_KEY;
  if (!endpoint || !chave) return null;
  return criarLeitorAzure({ endpoint, chave, versaoDaApi: process.env.AZURE_DI_API_VERSION || undefined });
}

/** A dica de região para a leitura, pelo país da casa (ZZ = várias: sem dica, a leitura decide). */
export function localeDoPais(pais: string): string | undefined {
  return ({ BR: 'pt-BR', US: 'en-US', JP: 'ja-JP' } as Record<string, string>)[pais];
}
