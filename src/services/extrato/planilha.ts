// Leitura de planilhas (.xls binário e .xlsx) para os leitores do BTG e da
// fatura do Itaú. Só abre se os bytes forem de planilha; fórmulas e HTML não
// são interpretados.

import * as XLSX from 'xlsx';

export type Celula = string | number | boolean | null;

const ASSINATURA_OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]); // .xls
const ASSINATURA_ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]); // .xlsx

export function ehPlanilha(bytes: Buffer): boolean {
  return bytes.subarray(0, 8).equals(ASSINATURA_OLE) || bytes.subarray(0, 4).equals(ASSINATURA_ZIP);
}

/** Rótulo comparável: sem acento, maiúsculo, sem ":" no fim. */
export function rotulo(valor: Celula): string {
  return typeof valor === 'string'
    ? valor.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/:$/, '').trim()
    : '';
}

/** Linhas da primeira aba que tem os rótulos pedidos numa mesma linha. */
export function lerAba(bytes: Buffer, rotulosObrigatorios: string[]): Celula[][] | null {
  if (!ehPlanilha(bytes)) return null;
  try {
    const livro = XLSX.read(bytes, { type: 'buffer', cellDates: false, cellHTML: false, cellFormula: false });
    for (const nome of livro.SheetNames) {
      const linhas = XLSX.utils.sheet_to_json<Celula[]>(livro.Sheets[nome], {
        header: 1, raw: true, defval: null, blankrows: false,
      });
      if (linhas.some((l) => rotulosObrigatorios.every((r) => l.some((c) => rotulo(c) === r)))) return linhas;
    }
  } catch {
    return null;
  }
  return null;
}

/** Data de célula: número serial do Excel ou texto DD/MM/AAAA. */
export function dataDaCelula(valor: Celula): string | null {
  if (typeof valor === 'number' && Number.isFinite(valor)) {
    const d = XLSX.SSF.parse_date_code(valor);
    if (!d || !d.y) return null;
    return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
  }
  if (typeof valor === 'string') {
    const m = valor.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  }
  return null;
}

/** Planilha criptografada (a fatura do BTG vem com senha). */
export function ehPlanilhaComSenha(bytes: Buffer): boolean {
  if (!ehPlanilha(bytes)) return false;
  try {
    XLSX.read(bytes, { type: 'buffer', bookSheets: true });
    return false;
  } catch (err) {
    return /password|encrypt/i.test((err as Error).message ?? '');
  }
}
