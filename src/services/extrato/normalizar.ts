// Funções puras compartilhadas pelos leitores: decodificação, valores, datas
// e a chave natural que identifica a mesma linha em arquivos diferentes.

import { mascararCpf } from './cpf';
import type { LinhaComChave, LinhaExtrato, SaldoInformado } from './tipos';

/**
 * Decodifica o arquivo. Tenta UTF-8 estrito e só cai para Windows-1252 se os
 * bytes não forem UTF-8 válido. Não confia no cabeçalho: o OFX do Itaú
 * declara CHARSET:1252 e vem em UTF-8.
 */
export function decodificar(bytes: Buffer): string {
  let texto: string;
  try {
    texto = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    texto = new TextDecoder('windows-1252').decode(bytes);
  }
  return texto.replace(/^﻿/, '');
}

/**
 * Converte um valor em texto para centavos. Aceita "1.234,56", "-13,14",
 * "-13.14" e "1234.5". O último separador com 1 ou 2 dígitos depois é o
 * decimal; os outros são de milhar. Devolve null se não for um número.
 */
export function valorEmCentavos(texto: string): number | null {
  const limpo = texto.trim().replace(/\s/g, '');
  if (!/^[+-]?[\d.,]+$/.test(limpo) || !/\d/.test(limpo)) return null;

  const negativo = limpo.startsWith('-');
  const semSinal = limpo.replace(/^[+-]/, '');
  const decimal = semSinal.match(/[.,](\d{1,2})$/);

  const inteiroTexto = (decimal ? semSinal.slice(0, -decimal[0].length) : semSinal).replace(/[.,]/g, '');
  const centavosTexto = decimal ? decimal[1].padEnd(2, '0') : '00';
  if (inteiroTexto !== '' && !/^\d+$/.test(inteiroTexto)) return null;

  const centavos = Number(inteiroTexto || '0') * 100 + Number(centavosTexto);
  return negativo ? -centavos : centavos;
}

/** "20260803100000[-03:EST]" ou "2026-08-03" → "2026-08-03". */
export function dataIso(texto: string): string | null {
  const m = texto.trim().match(/^(\d{4})-?(\d{2})-?(\d{2})/);
  if (!m) return null;
  const [, ano, mes, dia] = m;
  const data = new Date(Date.UTC(Number(ano), Number(mes) - 1, Number(dia)));
  if (data.getUTCMonth() !== Number(mes) - 1 || data.getUTCDate() !== Number(dia)) return null;
  return `${ano}-${mes}-${dia}`;
}

const DIA_MS = 24 * 60 * 60 * 1000;

/**
 * O Pix do Itaú termina com a data real ("PIX QRS PADARIA12/08", ou
 * "...12 08" no OFX), que pode ser anterior ao lançamento. Só aceita datas até
 * 10 dias antes do lançamento, para não confundir com números da descrição.
 */
export function extrairDataOriginal(descricao: string, dataLancamento: string): string | null {
  const m = descricao.trim().match(/(\d{2})[/ ](\d{2})$/);
  if (!m) return null;
  const dia = Number(m[1]);
  const mes = Number(m[2]);
  if (dia < 1 || dia > 31 || mes < 1 || mes > 12) return null;

  const lancamento = new Date(`${dataLancamento}T00:00:00Z`);
  for (const ano of [lancamento.getUTCFullYear(), lancamento.getUTCFullYear() - 1]) {
    const candidata = new Date(Date.UTC(ano, mes - 1, dia));
    if (candidata.getUTCMonth() !== mes - 1) continue;
    const diferenca = (lancamento.getTime() - candidata.getTime()) / DIA_MS;
    if (diferenca >= 0 && diferenca <= 10) return candidata.toISOString().slice(0, 10);
  }
  return null;
}

/** Tamanho em que o OFX do Itaú corta a descrição. */
const LIMITE_DESCRICAO = 25;

/**
 * Descrição comparável entre OFX e TXT: os 25 primeiros caracteres, em
 * maiúsculas, sem acento, com o que não é letra ou dígito virando espaço.
 * "INT /SANASA" (TXT) e "INT  SANASA" (OFX) ficam iguais.
 */
export function normalizarDescricao(descricao: string): string {
  return Array.from(descricao.trim())
    .slice(0, LIMITE_DESCRICAO)
    .join('')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

/**
 * Atribui a chave natural de cada linha: data (com hora, se o banco informa)
 * | centavos | descrição normalizada | ordinal. O ordinal separa linhas
 * idênticas no mesmo arquivo (dois cafés iguais no mesmo dia), na ordem em
 * que aparecem.
 */
export function atribuirChaves(linhas: LinhaExtrato[]): LinhaComChave[] {
  const vistas = new Map<string, number>();
  return linhas.map((lida) => {
    // daqui em diante o CPF não existe mais: nem no texto, nem nas chaves
    const linha = {
      ...lida,
      descricao: mascararCpf(lida.descricao),
      acao: lida.acao === null ? null : mascararCpf(lida.acao),
      contraparte: lida.contraparte === null ? null : mascararCpf(lida.contraparte),
    };
    const descricaoNormalizada = normalizarDescricao(linha.descricao);
    const quando = linha.horaLancamento ? `${linha.dataLancamento} ${linha.horaLancamento}` : linha.dataLancamento;
    // na fatura, a mesma compra volta todo mês com a data original: o número
    // da parcela separa a 5/12 da 6/12
    const parcela = linha.parcelaNumero ? `|p${linha.parcelaNumero}/${linha.parcelaTotal ?? ''}` : '';
    const base = `${quando}|${linha.valorCentavos}|${descricaoNormalizada}${parcela}`;
    const ordinal = (vistas.get(base) ?? 0) + 1;
    vistas.set(base, ordinal);
    return { ...linha, descricaoNormalizada, ordinal, chaveNatural: `${base}|${ordinal}` };
  });
}

/** Linhas de saldo que alguns bancos misturam com os movimentos. */
export function ehLinhaDeSaldo(descricao: string): boolean {
  return /^SALDO (ANTERIOR|TOTAL|DO DIA|DISPON|DI[AÁ]RIO)/i.test(descricao.trim());
}

/**
 * Um saldo por dia, em ordem de data. "Saldo anterior" só vale se não houver
 * outro saldo no mesmo dia; entre os demais, o último lido.
 */
export function saldosPorDia(lidos: { data: string | null; centavos: number | null; anterior?: boolean }[]): SaldoInformado[] {
  const porDia = new Map<string, { centavos: number; anterior: boolean }>();
  for (const s of lidos) {
    if (!s.data || s.centavos === null) continue;
    const atual = porDia.get(s.data);
    if (atual && !atual.anterior && s.anterior) continue;
    porDia.set(s.data, { centavos: s.centavos, anterior: s.anterior === true });
  }
  return [...porDia].sort(([a], [b]) => a.localeCompare(b)).map(([data, s]) => ({ data, centavos: s.centavos }));
}

/** Só os 4 últimos dígitos da conta: o suficiente para conferir, sem guardar o número. */
export function finalDaConta(conta: string | null | undefined): string | null {
  const digitos = (conta ?? '').replace(/\D/g, '');
  return digitos.length >= 4 ? digitos.slice(-4) : null;
}

/**
 * Descrição comparável para a memória ("da última vez, isto virou..."): sem a
 * data do Pix no fim. No Nubank a descrição traz documento, banco e agência,
 * então a memória usa só tipo e favorecido.
 */
export function chaveMemoria(
  linha: { descricao: string; acao: string | null; contraparte: string | null },
  banco: string | null
): string {
  // Nubank e Mercado Pago: o tipo é longo e cortaria o nome de quem recebeu ou pagou
  if ((banco === '0260' || banco === '323') && linha.contraparte) {
    return `${linha.acao ?? ''} ${linha.contraparte}`
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, ' ')
      .trim()
      .slice(0, 200);
  }
  return normalizarDescricao(linha.descricao).replace(/\s*\d{2} \d{2}$/, '').trim();
}
