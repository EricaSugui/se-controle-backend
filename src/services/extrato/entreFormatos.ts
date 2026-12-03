// O PDF do Itaú não traz a descrição curta do TXT e do OFX ("PIX TRANSF Erica
// A27/11"), nem identificador. Entre ele e os outros dois, a mesma linha é
// reconhecida por conta, data e valor; o nome decide quando há mais de uma.
// O mesmo vale entre a fatura em PDF e a em planilha (aqui, também a parcela),
// e entre a fatura do Nubank em PDF e em CSV.

import type { FormatoExtrato } from './tipos';

export type LinhaAParear = { indice: number; data: string; centavos: number; texto: string };
export type Candidato = { id: number; data: string; centavos: number; texto: string };

/** Com que formatos já importados a linha deste formato pode se encontrar. */
export function formatosParceiros(formato: FormatoExtrato, banco: string | null): FormatoExtrato[] {
  if (banco === '0260') {
    if (formato === 'nubank_cartao_pdf') return ['nubank_cartao_csv'];
    return formato === 'nubank_cartao_csv' ? ['nubank_cartao_pdf'] : [];
  }
  if (banco !== '0341') return [];
  if (formato === 'itau_fatura_pdf') return ['itau_fatura'];
  if (formato === 'itau_fatura') return ['itau_fatura_pdf'];
  if (formato === 'itau_pdf') return ['itau_txt', 'ofx'];
  return formato === 'itau_txt' || formato === 'ofx' ? ['itau_pdf'] : [];
}

/** Na fatura, a data da compra se repete todo mês: a parcela separa as linhas. */
export const chaveParaParear = (data: string, parcela: number | null | undefined) => (parcela ? `${data}|${parcela}` : data);

const palavras = (t: string) =>
  t.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().split(/[^A-Z]+/).filter((p) => p.length >= 3);

/** Quantas palavras do nome aparecem no outro texto, inteiras ou cortadas. */
function semelhanca(a: string, b: string): number {
  const outras = palavras(b);
  return palavras(a).filter((p) => outras.some((o) => o.startsWith(p) || p.startsWith(o))).length;
}

/** Índice da linha → id do movimento. Cada movimento serve a uma linha só. */
export function parearEntreFormatos(linhas: LinhaAParear[], candidatos: Candidato[]): Map<number, number> {
  const pares = linhas.flatMap((l) =>
    candidatos
      .filter((c) => c.data === l.data && c.centavos === l.centavos)
      .map((c) => ({ indice: l.indice, id: c.id, nota: semelhanca(l.texto, c.texto) }))
  );
  pares.sort((a, b) => b.nota - a.nota || a.indice - b.indice || a.id - b.id);
  const escolhidos = new Map<number, number>();
  const usados = new Set<number>();
  for (const p of pares) {
    if (escolhidos.has(p.indice) || usados.has(p.id)) continue;
    escolhidos.set(p.indice, p.id);
    usados.add(p.id);
  }
  return escolhidos;
}
