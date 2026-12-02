import { criarRitmo } from './ritmo';
import { candidatosDoResultado, criarLeitorAzure, dataPelaOrdem, ErroLeitura, localeDoPais, TAMANHO_MAXIMO_DA_LEITURA } from './azure';

const resultado = (campos: Record<string, unknown>) => ({ status: 'succeeded', analyzeResult: { documents: [{ fields: campos }] } });

describe('candidatosDoResultado', () => {
  it('lê estabelecimento, data, total e moeda', () => {
    expect(
      candidatosDoResultado(
        resultado({
          MerchantName: { valueString: '  Padaria   Sol ' },
          TransactionDate: { valueDate: '2026-11-25' },
          Total: { valueCurrency: { amount: 45.9, currencyCode: 'BRL' } },
        })
      )
    ).toEqual({ estabelecimento: 'Padaria Sol', data_documento: '2026-11-25', valor: 45.9, moeda: 'BRL' });
  });

  it('iene e dólar; total só como número (versão antiga da API) fica sem moeda', () => {
    expect(candidatosDoResultado(resultado({ Total: { valueCurrency: { amount: 1500, currencyCode: 'JPY' } } }))).toMatchObject({ valor: 1500, moeda: 'JPY' });
    expect(candidatosDoResultado(resultado({ Total: { valueCurrency: { amount: 12.345, currencyCode: 'usd' } } }))).toMatchObject({ valor: 12.35, moeda: 'USD' });
    expect(candidatosDoResultado(resultado({ Total: { valueNumber: 80 } }))).toMatchObject({ valor: 80, moeda: null });
  });

  it('o que não bate vira null: moeda desconhecida, data inválida, total zero ou negativo', () => {
    const r = candidatosDoResultado(resultado({ TransactionDate: { valueDate: '25/11/2026' }, Total: { valueCurrency: { amount: 10, currencyCode: 'CAD' } } }));
    expect(r).toEqual({ estabelecimento: null, data_documento: null, valor: 10, moeda: null });
    expect(candidatosDoResultado(resultado({ Total: { valueCurrency: { amount: 0, currencyCode: 'BRL' } } })).valor).toBeNull();
    expect(candidatosDoResultado(resultado({ Total: { valueCurrency: { amount: -5, currencyCode: 'BRL' } } })).valor).toBeNull();
    expect(candidatosDoResultado({})).toEqual({ estabelecimento: null, data_documento: null, valor: null, moeda: null });
  });

  it('ignora CPF/CNPJ do emitente, endereço e itens (nada disso sai da leitura)', () => {
    const r = candidatosDoResultado(
      resultado({
        MerchantName: { valueString: 'Clínica' },
        MerchantAddress: { content: 'Rua das Flores 10' },
        MerchantTaxId: { valueString: '12.345.678/0001-90' },
        Items: { valueArray: [{ valueObject: { Description: { valueString: 'remédio' } } }] },
        Total: { valueCurrency: { amount: 100, currencyCode: 'BRL' } },
      })
    );
    expect(Object.keys(r).sort()).toEqual(['data_documento', 'estabelecimento', 'moeda', 'valor']);
    expect(JSON.stringify(r)).not.toMatch(/Flores|12\.345|remédio/);
  });
});

describe('criarLeitorAzure', () => {
  const bytes = Buffer.from('foto');
  const resp = (status: number, corpo: unknown = {}, cabecalhos: Record<string, string> = {}) =>
    ({ status, ok: status >= 200 && status < 300, headers: new Headers(cabecalhos), json: async () => corpo }) as unknown as Response;

  it('envia, espera o resultado e devolve os candidatos; manda a chave e o tipo, e NÃO manda dica de região', async () => {
    const chamadas: { url: string; init?: RequestInit }[] = [];
    let consultas = 0;
    const buscar = (async (url: string, init?: RequestInit) => {
      chamadas.push({ url, init });
      if (init?.method === 'POST') return resp(202, {}, { 'operation-location': 'https://x.cognitiveservices.azure.com/resultado/1' });
      consultas++;
      return consultas === 1
        ? resp(200, { status: 'running' })
        : resp(200, resultado({ MerchantName: { valueString: 'Loja' }, Total: { valueCurrency: { amount: 9.9, currencyCode: 'USD' } } }));
    }) as unknown as typeof fetch;
    const leitor = criarLeitorAzure({ endpoint: 'https://x.cognitiveservices.azure.com/', chave: 'CHAVE-SECRETA', buscar, esperaMs: 0 });

    const r = await leitor.ler(bytes, 'image/jpeg', 'en-US');
    expect(r).toEqual({ estabelecimento: 'Loja', data_documento: null, valor: 9.9, moeda: 'USD' });
    expect(chamadas[0].url).toBe('https://x.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-receipt:analyze?api-version=2024-11-30');
    expect((chamadas[0].init!.headers as Record<string, string>)['Content-Type']).toBe('image/jpeg');
    expect((chamadas[0].init!.headers as Record<string, string>)['Ocp-Apim-Subscription-Key']).toBe('CHAVE-SECRETA');
    expect(consultas).toBe(2);
  });

  it('PDF sem país: também não manda locale', async () => {
    let url = '';
    const buscar = (async (u: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        url = u;
        return resp(202, {}, { 'operation-location': 'https://x/r' });
      }
      return resp(200, resultado({}));
    }) as unknown as typeof fetch;
    await criarLeitorAzure({ endpoint: 'https://x', chave: 'k', buscar, esperaMs: 0 }).ler(bytes, 'application/pdf');
    expect(url).not.toContain('locale');
  });

  it('erros: limite do plano (429), chave recusada, leitura que falhou, demora demais; a chave nunca vai na mensagem', async () => {
    const leitor = (status: number, depois?: unknown) =>
      criarLeitorAzure({
        endpoint: 'https://x',
        chave: 'CHAVE-SECRETA',
        esperaMs: 0,
        dormir: async () => {},
        tentativas: 2,
        buscar: (async (_u: string, init?: RequestInit) =>
          init?.method === 'POST' ? resp(status, {}, { 'operation-location': 'https://x/r' }) : resp(200, depois ?? { status: 'running' })) as unknown as typeof fetch,
      });
    await expect(leitor(429).ler(bytes, 'image/jpeg')).rejects.toMatchObject({ status: 429 });
    await expect(leitor(401).ler(bytes, 'image/jpeg')).rejects.toMatchObject({ status: 502, message: expect.not.stringContaining('CHAVE') });
    await expect(leitor(500).ler(bytes, 'image/jpeg')).rejects.toMatchObject({ status: 502 });
    await expect(leitor(202, { status: 'failed' }).ler(bytes, 'image/jpeg')).rejects.toMatchObject({ status: 422 });
    await expect(leitor(202).ler(bytes, 'image/jpeg')).rejects.toMatchObject({ status: 504 });
    await expect(leitor(202).ler(bytes, 'image/jpeg')).rejects.toBeInstanceOf(ErroLeitura);
  });
});

describe('dataPelaOrdem (data numérica ambígua)', () => {
  it('a moeda da nota decide: real é dia/mês, dólar é mês/dia', () => {
    expect(dataPelaOrdem('05/12/2026', 'BRL')).toBe('2026-12-05');
    expect(dataPelaOrdem('12/05/2026', 'USD')).toBe('2026-12-05');
    expect(dataPelaOrdem('Data: 03-11-26 14:32', 'BRL')).toBe('2026-11-03');
    // o que está na nota vale mais que o país da casa
    expect(dataPelaOrdem('11/03/2026', 'USD', 'pt-BR')).toBe('2026-11-03');
  });

  it('sem moeda, vale o país da casa; sem nenhum dos dois, não decide', () => {
    expect(dataPelaOrdem('05/12/2026', null, 'pt-BR')).toBe('2026-12-05');
    expect(dataPelaOrdem('05/12/2026', null, 'en-US')).toBe('2026-05-12');
    expect(dataPelaOrdem('05/12/2026', null)).toBeNull();
    expect(dataPelaOrdem('05/12/2026', 'JPY', 'ja-JP')).toBeNull();
  });

  it('se a ordem esperada não forma data, usa a outra; texto sem data numérica não decide', () => {
    expect(dataPelaOrdem('25/11/2026', 'USD')).toBe('2026-11-25');
    expect(dataPelaOrdem('31/02/2026', 'BRL')).toBeNull();
    expect(dataPelaOrdem('2026年12月5日', 'JPY', 'ja-JP')).toBeNull();
    expect(dataPelaOrdem('May 12, 2026', 'USD')).toBeNull();
  });

  it('corrige a data que a Azure leu na ordem errada, a partir do texto da nota', () => {
    const r = candidatosDoResultado(
      resultado({ TransactionDate: { valueDate: '2026-05-12', content: '05/12/2026' }, Total: { valueCurrency: { amount: 45.9, currencyCode: 'BRL' } } }),
      'pt-BR'
    );
    expect(r.data_documento).toBe('2026-12-05');
  });
});

describe('limites do plano gratuito', () => {
  it('arquivo acima de 4 MB nem é enviado', async () => {
    let chamou = false;
    const leitor = criarLeitorAzure({ endpoint: 'https://x', chave: 'k', buscar: (async () => { chamou = true; return {} as Response; }) as unknown as typeof fetch });
    await expect(leitor.ler(Buffer.alloc(TAMANHO_MAXIMO_DA_LEITURA + 1), 'application/pdf')).rejects.toMatchObject({ status: 413 });
    expect(chamou).toBe(false);
  });

  it('consulta recusada por excesso (429) não derruba a leitura: pergunta de novo', async () => {
    const resp = (status: number, corpo: unknown = {}) =>
      ({ status, ok: status < 300, headers: new Headers({ 'operation-location': 'https://x/r' }), json: async () => corpo }) as unknown as Response;
    let consultas = 0;
    const buscar = (async (_u: string, init?: RequestInit) => {
      if (init?.method === 'POST') return resp(202);
      return ++consultas === 1 ? resp(429) : resp(200, resultado({ MerchantName: { valueString: 'Loja' } }));
    }) as unknown as typeof fetch;
    expect((await criarLeitorAzure({ endpoint: 'https://x', chave: 'k', buscar, esperaMs: 0 }).ler(Buffer.from('x'), 'image/jpeg')).estabelecimento).toBe('Loja');
  });
});

describe('limite de chamadas e nova tentativa', () => {
  const resp = (status: number, corpo: unknown = {}, cabecalhos: Record<string, string> = {}) =>
    ({ status, ok: status < 300, headers: new Headers({ 'operation-location': 'https://x/r', ...cabecalhos }), json: async () => corpo }) as unknown as Response;

  it('envio recusado por excesso: espera o que a Azure pedir e tenta mais uma vez', async () => {
    const pausas: number[] = [];
    let envios = 0;
    const buscar = (async (_u: string, init?: RequestInit) => {
      if (init?.method === 'POST') return ++envios === 1 ? resp(429, {}, { 'retry-after': '7' }) : resp(202);
      return resp(200, resultado({ MerchantName: { valueString: 'Loja' } }));
    }) as unknown as typeof fetch;
    const leitor = criarLeitorAzure({ endpoint: 'https://x', chave: 'k', buscar, esperaMs: 0, dormir: async (ms) => void pausas.push(ms) });
    expect((await leitor.ler(Buffer.from('x'), 'image/jpeg')).estabelecimento).toBe('Loja');
    expect(envios).toBe(2);
    expect(pausas[0]).toBe(7000);
  });

  it('com a fila cheia recusa na hora, sem chamar a Azure, e o lugar volta quando a leitura termina', async () => {
    let chamadas = 0;
    const buscar = (async (_u: string, init?: RequestInit) => {
      chamadas++;
      return init?.method === 'POST' ? resp(202) : resp(200, resultado({}));
    }) as unknown as typeof fetch;
    const ritmo = criarRitmo({ maxNaFila: 1, intervaloMs: 0, chamadasPorMinuto: 100 });
    const leitor = criarLeitorAzure({ endpoint: 'https://x', chave: 'k', buscar, esperaMs: 0, ritmo });
    const primeira = leitor.ler(Buffer.from('x'), 'image/jpeg');
    await expect(leitor.ler(Buffer.from('x'), 'image/jpeg')).rejects.toMatchObject({ status: 429, message: expect.stringMatching(/muitas leituras/) });
    await primeira;
    expect(chamadas).toBe(2);
    await leitor.ler(Buffer.from('x'), 'image/jpeg'); // o lugar voltou
    expect(chamadas).toBe(4);
  });
});

describe('localeDoPais', () => {
  it('BR, US e JP dão a dica; "várias" (ZZ) e desconhecido ficam sem', () => {
    expect(localeDoPais('BR')).toBe('pt-BR');
    expect(localeDoPais('US')).toBe('en-US');
    expect(localeDoPais('JP')).toBe('ja-JP');
    expect(localeDoPais('ZZ')).toBeUndefined();
    expect(localeDoPais('')).toBeUndefined();
  });
});
