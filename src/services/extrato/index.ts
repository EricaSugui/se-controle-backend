// Ponto de entrada dos leitores. Cada leitor diz se reconhece o arquivo
// (pelo conteúdo, não pela extensão) e o lê. Para incluir um banco novo
// (CSV do Nubank, Excel do BTG), basta acrescentar um item em LEITORES.

import { ehBtgXls, lerBtgXls } from './btgXls';
import { ehItauFatura, lerItauFatura } from './itauFatura';
import { ehBtgFatura, lerBtgFatura } from './btgFatura';
import { ehItauFaturaPdf, lerItauFaturaPdf } from './itauFaturaPdf';
import { ehItauPdf, lerItauPdf } from './itauPdf';
import { lerItauTxt, ehItauTxt } from './itauTxt';
import { atribuirChaves, decodificar } from './normalizar';
import { ehPlanilhaComSenha } from './planilha';
import { ehPdf, extrairItensPdf, PdfComSenha } from './pdf';
import { abrirPlanilhaCifrada, CifraNaoSuportada, ehPlanilhaCifrada, SenhaIncorreta } from './planilhaCifrada';
import { ehMercadoPagoContaPdf, lerMercadoPagoContaPdf } from './mercadoPagoContaPdf';
import { ehMercadoPagoPdf, lerMercadoPagoPdf } from './mercadoPagoPdf';
import { ehNubankCsv, lerNubankCsv } from './nubank';
import { ehNubankCartaoCsv, lerNubankCartaoCsv } from './nubankCartao';
import { ehNubankFaturaPdf, lerNubankFaturaPdf } from './nubankFaturaPdf';
import { ehOfx, lerOfx } from './ofx';
import { FormatoNaoReconhecido, type ExtratoLido, type LeituraExtrato } from './tipos';

// Planilha protegida que não passa pela senha: lida sem senha (lerExtrato) ou
// num formato de proteção que o Tenência não abre (.xls antigo, .ods).
const MENSAGEM_PLANILHA_COM_SENHA =
  'Este arquivo está protegido por senha. Abra no Excel ou no LibreOffice com a senha, salve uma cópia sem senha e importe a cópia.';

type Leitor = {
  reconhece: (texto: string, bytes: Buffer) => boolean;
  ler: (texto: string, bytes: Buffer) => LeituraExtrato;
};

const LEITORES: Leitor[] = [
  // Binários primeiro: o texto decodificado de um .xls não significa nada.
  { reconhece: ehBtgXls, ler: lerBtgXls },
  { reconhece: ehItauFatura, ler: lerItauFatura },
  { reconhece: ehBtgFatura, ler: lerBtgFatura },
  { reconhece: ehOfx, ler: lerOfx },
  { reconhece: ehItauTxt, ler: lerItauTxt },
  { reconhece: ehNubankCsv, ler: lerNubankCsv },
  { reconhece: ehNubankCartaoCsv, ler: lerNubankCartaoCsv },
];

export function lerExtrato(bytes: Buffer): ExtratoLido {
  const texto = decodificar(bytes);
  const leitor = LEITORES.find((l) => l.reconhece(texto, bytes));
  if (!leitor && ehPlanilhaComSenha(bytes)) throw new FormatoNaoReconhecido(MENSAGEM_PLANILHA_COM_SENHA);
  if (!leitor) throw new FormatoNaoReconhecido();

  const leitura = leitor.ler(texto, bytes);
  return { ...leitura, linhas: atribuirChaves(leitura.linhas) };
}

/**
 * Como lerExtrato, mas também lê PDF (assíncrono: a pdf.js abre o arquivo,
 * com a senha, se houver). É o que a rota de importação usa.
 */
export async function lerExtratoArquivo(bytes: Buffer, opcoes: { senha?: string | null } = {}): Promise<ExtratoLido> {
  if (!ehPdf(bytes)) {
    // .xlsx protegido (a fatura do BTG): pede a senha como o PDF e abre em memória
    if (ehPlanilhaCifrada(bytes)) {
      if (!opcoes.senha) throw new PdfComSenha('pdf_com_senha', 'planilha');
      let aberta: Buffer;
      try {
        aberta = abrirPlanilhaCifrada(bytes, opcoes.senha);
      } catch (err) {
        if (err instanceof SenhaIncorreta) throw new PdfComSenha('senha_incorreta', 'planilha');
        if (err instanceof CifraNaoSuportada) throw new FormatoNaoReconhecido(MENSAGEM_PLANILHA_COM_SENHA);
        throw err;
      }
      return lerExtrato(aberta);
    }
    return lerExtrato(bytes);
  }
  const itens = await extrairItensPdf(bytes, opcoes.senha);
  const leitor = [
    { reconhece: ehItauPdf, ler: lerItauPdf },
    { reconhece: ehItauFaturaPdf, ler: lerItauFaturaPdf },
    { reconhece: ehMercadoPagoContaPdf, ler: lerMercadoPagoContaPdf },
    { reconhece: ehMercadoPagoPdf, ler: lerMercadoPagoPdf },
    { reconhece: ehNubankFaturaPdf, ler: lerNubankFaturaPdf },
  ].find((l) => l.reconhece(itens))?.ler;
  if (!leitor) {
    throw new FormatoNaoReconhecido('Por enquanto, o Tenência lê em PDF o extrato da conta e a fatura do cartão do Itaú e do Mercado Pago, além da fatura do cartão Nubank.');
  }
  const leitura = leitor(itens);
  return { ...leitura, linhas: atribuirChaves(leitura.linhas) };
}

export { FormatoNaoReconhecido } from './tipos';
export { PdfComSenha } from './pdf';
export type { ExtratoLido, LinhaComChave } from './tipos';
export { FORMATOS_FATURA } from './tipos';
