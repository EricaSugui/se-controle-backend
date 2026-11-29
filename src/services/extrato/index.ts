// Ponto de entrada dos leitores. Cada leitor diz se reconhece o arquivo
// (pelo conteúdo, não pela extensão) e o lê. Para incluir um banco novo
// (CSV do Nubank, Excel do BTG), basta acrescentar um item em LEITORES.

import { ehBtgXls, lerBtgXls } from './btgXls';
import { ehItauFatura, lerItauFatura } from './itauFatura';
import { lerItauTxt, ehItauTxt } from './itauTxt';
import { atribuirChaves, decodificar } from './normalizar';
import { ehNubankCsv, lerNubankCsv } from './nubank';
import { ehOfx, lerOfx } from './ofx';
import { FormatoNaoReconhecido, type ExtratoLido, type LeituraExtrato } from './tipos';

type Leitor = {
  reconhece: (texto: string, bytes: Buffer) => boolean;
  ler: (texto: string, bytes: Buffer) => LeituraExtrato;
};

const LEITORES: Leitor[] = [
  // Binários primeiro: o texto decodificado de um .xls não significa nada.
  { reconhece: ehBtgXls, ler: lerBtgXls },
  { reconhece: ehItauFatura, ler: lerItauFatura },
  { reconhece: ehOfx, ler: lerOfx },
  { reconhece: ehItauTxt, ler: lerItauTxt },
  { reconhece: ehNubankCsv, ler: lerNubankCsv },
];

export function lerExtrato(bytes: Buffer): ExtratoLido {
  const texto = decodificar(bytes);
  const leitor = LEITORES.find((l) => l.reconhece(texto, bytes));
  if (!leitor) throw new FormatoNaoReconhecido();

  const leitura = leitor.ler(texto, bytes);
  return { ...leitura, linhas: atribuirChaves(leitura.linhas) };
}

export { FormatoNaoReconhecido } from './tipos';
export { limparNomeArquivo } from './normalizar';
export type { ExtratoLido, LinhaComChave } from './tipos';
export { FORMATOS_FATURA } from './tipos';
