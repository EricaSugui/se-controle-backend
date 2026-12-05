// Conferência do nome no cabeçalho do arquivo com o do titular da conta
// escolhida, para pegar arquivo trocado. O nome do arquivo é usado só na
// memória, nesta comparação: nunca é gravado, devolvido nem registrado.
// É proteção contra engano, não prova de identidade: a pessoa pode confirmar.

import { rotulo, type Celula } from './planilha';
import type { ItemPdf } from './pdf';

const PARTICULAS = new Set(['DA', 'DE', 'DO', 'DAS', 'DOS', 'E']);

const partes = (nome: string) =>
  nome.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().split(/[^A-Z]+/).filter((p) => p && !PARTICULAS.has(p));

/** O texto do cabeçalho, se parecer um nome (letras, espaços, ponto e apóstrofo). */
export function nomeProvavel(texto: unknown): string | null {
  const t = typeof texto === 'string' ? texto.trim() : '';
  return /^\p{L}[\p{L} .'-]*$/u.test(t) ? t : null;
}

/** Primeiro nome igual e, havendo sobrenome dos dois lados, algum em comum. */
export function nomeConfere(noArquivo: string, noSistema: string): boolean {
  const arquivo = partes(noArquivo);
  const [primeiro, ...sobrenomes] = partes(noSistema);
  if (!primeiro || arquivo.length === 0) return true;
  if (!arquivo.includes(primeiro)) return false;
  if (sobrenomes.length === 0 || arquivo.length === 1) return true;
  return sobrenomes.some((s) => s !== primeiro && arquivo.includes(s));
}

const semAcento = (texto: string | null | undefined) => (texto ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();

/**
 * Pix para a própria titular: o favorecido tem o primeiro e o último nome
 * dela. Só olha o favorecido por extenso (TXT do Itaú, BTG, Nubank).
 */
export function ehParaATitular(m: { contraparte: string | null }, nomeTitular: string | null): boolean {
  const partes = semAcento(nomeTitular).split(/\s+/).filter((p) => p.length >= 2);
  if (partes.length < 2 || !m.contraparte) return false;
  const favorecido = ` ${semAcento(m.contraparte).replace(/[^A-Z0-9]+/g, ' ')} `;
  return favorecido.includes(` ${partes[0]} `) && favorecido.includes(` ${partes[partes.length - 1]} `);
}

/** PDF: o texto logo acima (até 40 pontos) da linha que casa com o rótulo, na primeira página. */
export function nomeAcimaDe(itens: ItemPdf[], rotuloPdf: RegExp): string | null {
  const r = itens.find((i) => i.pagina === 1 && rotuloPdf.test(i.texto));
  if (!r) return null;
  const acima = itens
    .filter((i) => i.pagina === 1 && i.y > r.y + 2 && i.y - r.y <= 40 && Math.abs(i.x - r.x) <= 130 && i.texto.includes(' '))
    .sort((a, b) => a.y - b.y)
    .map((i) => nomeProvavel(i.texto))
    .find(Boolean);
  return acima ?? null;
}

/** PDF: o texto à direita do rótulo, na mesma linha. */
export function nomeAoLado(itens: ItemPdf[], rotuloPdf: RegExp): string | null {
  const r = itens.find((i) => rotuloPdf.test(i.texto));
  if (!r) return null;
  const aoLado = itens
    .filter((i) => i.pagina === r.pagina && Math.abs(i.y - r.y) <= 2 && i.x > r.x && i.texto.trim())
    .sort((a, b) => a.x - b.x)[0];
  return nomeProvavel(aoLado?.texto);
}

/** Planilha: a célula preenchida depois do rótulo ("Nome", "Cliente:"). */
export function nomeNaPlanilha(planilha: Celula[][], nomeDoRotulo: string): string | null {
  for (const linha of planilha.slice(0, 15)) {
    const i = linha.findIndex((c) => rotulo(c) === nomeDoRotulo);
    if (i >= 0) return nomeProvavel(linha.slice(i + 1).find((c) => c !== null && c !== ''));
  }
  return null;
}
