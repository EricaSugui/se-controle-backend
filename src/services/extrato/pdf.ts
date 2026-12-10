// Texto de um PDF com a posição de cada pedaço, para os leitores de fatura
// em PDF (Mercado Pago). Usa a pdf.js (pdfjs-dist, Apache-2.0), carregada
// por require (Node >= 22.13 carrega o módulo ESM assim). Nada é executado
// do PDF: sem eval, sem fontes do sistema, sem desenhar páginas.
//
// Senha: usada só para abrir o arquivo em memória; nunca é gravada nem
// registrada em log.

export type ItemPdf = { pagina: number; x: number; y: number; texto: string };

// Vale também para a planilha protegida: o código continua "pdf_com_senha"
// para o app que já está publicado pedir a senha sem atualização.
export class PdfComSenha extends Error {
  constructor(public codigo: 'pdf_com_senha' | 'senha_incorreta', arquivo: 'pdf' | 'planilha' = 'pdf') {
    const nome = arquivo === 'pdf' ? 'PDF' : 'arquivo';
    super(
      codigo === 'pdf_com_senha'
        ? `Este ${nome} está protegido por senha. Digite a senha do arquivo para importar.`
        : `A senha não abriu o ${nome}. Confira e tente de novo.`
    );
    this.name = 'PdfComSenha';
  }
}

export function ehPdf(bytes: Buffer): boolean {
  return bytes.subarray(0, 5).toString('latin1') === '%PDF-';
}

let pdfjs: any = null;
function carregarPdfjs() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  pdfjs ??= require('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjs;
}

/** Limite de páginas: fatura tem poucas; evita gastar tempo com PDF enorme. */
const MAX_PAGINAS = 60;

export async function extrairItensPdf(bytes: Buffer, senha?: string | null): Promise<ItemPdf[]> {
  const { getDocument, PasswordResponses } = carregarPdfjs();
  const tarefa = getDocument({
    data: new Uint8Array(bytes),
    password: senha ?? undefined,
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  });
  let doc;
  try {
    doc = await tarefa.promise;
  } catch (err) {
    const e = err as { name?: string; code?: number };
    if (e.name === 'PasswordException') {
      throw new PdfComSenha(e.code === PasswordResponses?.INCORRECT_PASSWORD ? 'senha_incorreta' : 'pdf_com_senha');
    }
    throw err;
  }

  try {
    const itens: ItemPdf[] = [];
    for (let p = 1; p <= Math.min(doc.numPages, MAX_PAGINAS); p++) {
      const pagina = await doc.getPage(p);
      const { items } = await pagina.getTextContent();
      for (const it of items as { str?: string; transform?: number[] }[]) {
        const texto = (it.str ?? '').replace(/\s+/g, ' ').trim();
        if (!texto || !it.transform) continue;
        itens.push({ pagina: p, x: Math.round(it.transform[4]), y: Math.round(it.transform[5]), texto });
      }
      pagina.cleanup();
    }
    return itens;
  } finally {
    // libera o documento (no pdf.js 6, destroy fica na tarefa de carga)
    await tarefa.destroy();
  }
}
