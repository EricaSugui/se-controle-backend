// Pacote fiscal (P3, C4c): as despesas dedutíveis do período, com os
// comprovantes, para o contador. Plano: se-controle-workspace,
// docs/planos/comprovantes.md, seção 13.
//
// Só regra pura (pastas, CSVs, pendências). Agnóstico por país: a natureza vem
// do catálogo da casa; nada aqui sabe o que é "saúde" ou "educação". Não
// calcula limite de dedução nem gera o arquivo de nenhum programa da Receita.

import { campoCsv, slug } from '../comprovantes/exportacao';

export type ComprovanteDaLinha = {
  id: number;
  chave_arquivo: string;
  tipo_conteudo: string;
  sha256: string;
  estabelecimento: string | null;
  documento_emitente: string | null;
  valor: number | null;
  moeda: string | null;
  data_documento: string | null;
};

/** Uma despesa dedutível; uma linha por comprovante (ou uma, com `comprovante` nulo, se não tem). */
export type LinhaFiscal = {
  despesa_id: number;
  despesa_data: string; // AAAA-MM-DD
  despesa_descricao: string | null;
  categoria: string | null;
  pago_por: string | null;
  valor: number; // total da despesa em reais
  moeda_original: string | null;
  valor_original: number | null;
  conversao: string | null;
  natureza_codigo: string;
  natureza_nome: string;
  beneficiario_id: number | null;
  beneficiario_nome: string | null;
  comprovante: ComprovanteDaLinha | null;
};

export type Conferencia = 'ok' | 'ARQUIVO ALTERADO' | 'ARQUIVO AUSENTE' | '';

export const SEM_BENEFICIARIO = 'Sem beneficiário';
export const SEM_COMPROVANTE = '(sem comprovante)';

const EXTENSOES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'application/pdf': 'pdf' };

const dataBr = (iso: string | null) => (iso ? iso.slice(0, 10).split('-').reverse().join('/') : '');
const numeroBr = (n: number | null) => (n == null ? '' : n.toFixed(2).replace('.', ','));
const centavos = (n: number) => Math.round(n * 100);

/** O que falta para a despesa estar completa no pacote. */
export function pendencias(l: Pick<LinhaFiscal, 'beneficiario_id' | 'comprovante'>): string[] {
  const falta: string[] = [];
  if (l.beneficiario_id == null) falta.push('sem beneficiário');
  if (l.comprovante == null) falta.push('sem comprovante');
  else if (!l.comprovante.documento_emitente) falta.push('sem CPF/CNPJ do prestador');
  return falta;
}

/** "maria/saude": pasta por beneficiário e natureza (slug, sem acento). */
export function pastaDa(l: Pick<LinhaFiscal, 'beneficiario_nome' | 'natureza_codigo'>): string {
  return `${slug(l.beneficiario_nome ?? SEM_BENEFICIARIO)}/${slug(l.natureza_codigo)}`;
}

/** Caminho do arquivo no ZIP; null se a despesa não tem comprovante. Nunca o nome original (pode ter CPF). */
export function caminhoNoPacote(l: LinhaFiscal): string | null {
  if (!l.comprovante) return null;
  const extensao = EXTENSOES[l.comprovante.tipo_conteudo] ?? 'bin';
  return `${pastaDa(l)}/${l.despesa_data}_${slug(l.comprovante.estabelecimento ?? l.despesa_descricao)}_${l.comprovante.id}.${extensao}`;
}

const csv = (cabecalho: string[], registros: (string | number | null)[][]) =>
  `﻿${[cabecalho, ...registros].map((r) => r.map(campoCsv).join(';')).join('\r\n')}\r\n`;

/** Resumo por beneficiário e natureza (quantidade, total, o que falta) e a linha de total. */
export function csvResumo(linhas: LinhaFiscal[]): string {
  const grupos = new Map<string, { beneficiario: string; natureza: string; qtd: number; total: number; semComprovante: number; semDocumento: number }>();
  for (const l of linhasPorDespesa(linhas)) {
    const chave = `${l.beneficiario_nome ?? SEM_BENEFICIARIO}|${l.natureza_nome}`;
    const g = grupos.get(chave) ?? { beneficiario: l.beneficiario_nome ?? SEM_BENEFICIARIO, natureza: l.natureza_nome, qtd: 0, total: 0, semComprovante: 0, semDocumento: 0 };
    g.qtd += 1;
    g.total += centavos(l.valor);
    if (!l.temComprovante) g.semComprovante += 1;
    else if (!l.temDocumento) g.semDocumento += 1;
    grupos.set(chave, g);
  }
  const ordenados = [...grupos.values()].sort((a, b) => a.beneficiario.localeCompare(b.beneficiario, 'pt-BR') || a.natureza.localeCompare(b.natureza, 'pt-BR'));
  const soma = ordenados.reduce((t, g) => ({ qtd: t.qtd + g.qtd, total: t.total + g.total, sc: t.sc + g.semComprovante, sd: t.sd + g.semDocumento }), { qtd: 0, total: 0, sc: 0, sd: 0 });
  return csv(
    ['Beneficiário', 'Natureza', 'Despesas', 'Total (R$)', 'Sem comprovante', 'Sem CPF/CNPJ do prestador'],
    [
      ...ordenados.map((g) => [g.beneficiario, g.natureza, g.qtd, numeroBr(g.total / 100), g.semComprovante, g.semDocumento]),
      ['TOTAL', '', soma.qtd, numeroBr(soma.total / 100), soma.sc, soma.sd],
    ]
  );
}

/** Uma linha por despesa: se tem comprovante com CPF/CNPJ, a nota decide o "tem documento". */
function linhasPorDespesa(linhas: LinhaFiscal[]) {
  const porDespesa = new Map<number, LinhaFiscal[]>();
  for (const l of linhas) porDespesa.set(l.despesa_id, [...(porDespesa.get(l.despesa_id) ?? []), l]);
  return [...porDespesa.values()].map((grupo) => ({
    ...grupo[0],
    temComprovante: grupo.some((g) => g.comprovante != null),
    temDocumento: grupo.some((g) => g.comprovante?.documento_emitente),
  }));
}

/**
 * Prestadores (quem recebeu): por beneficiário, natureza e CPF/CNPJ. O total é
 * o das despesas ligadas àquele prestador; despesa sem comprovante aparece
 * como "(sem comprovante)". O resumo é a referência dos totais.
 */
export function csvPrestadores(linhas: LinhaFiscal[]): string {
  type Grupo = { beneficiario: string; natureza: string; documento: string; estabelecimento: string; despesas: Map<number, number> };
  const grupos = new Map<string, Grupo>();
  for (const l of linhas) {
    const documento = l.comprovante?.documento_emitente ?? '';
    const estabelecimento = l.comprovante ? (l.comprovante.estabelecimento ?? '') : SEM_COMPROVANTE;
    const chave = `${l.beneficiario_nome ?? SEM_BENEFICIARIO}|${l.natureza_nome}|${documento}|${estabelecimento}`;
    const g = grupos.get(chave) ?? { beneficiario: l.beneficiario_nome ?? SEM_BENEFICIARIO, natureza: l.natureza_nome, documento, estabelecimento, despesas: new Map() };
    g.despesas.set(l.despesa_id, centavos(l.valor));
    grupos.set(chave, g);
  }
  const ordenados = [...grupos.values()].sort(
    (a, b) => a.beneficiario.localeCompare(b.beneficiario, 'pt-BR') || a.natureza.localeCompare(b.natureza, 'pt-BR') || a.estabelecimento.localeCompare(b.estabelecimento, 'pt-BR')
  );
  return csv(
    ['Beneficiário', 'Natureza', 'CPF/CNPJ do prestador', 'Estabelecimento', 'Despesas', 'Total (R$)'],
    ordenados.map((g) => [g.beneficiario, g.natureza, g.documento, g.estabelecimento, g.despesas.size, numeroBr([...g.despesas.values()].reduce((t, c) => t + c, 0) / 100)])
  );
}

/** Índice: uma linha por despesa e comprovante, com o caminho do arquivo, a conferência e o que falta. */
export function csvIndiceFiscal(entradas: { linha: LinhaFiscal; arquivo: string | null; conferencia: Conferencia }[]): string {
  return csv(
    [
      'Arquivo', 'Beneficiário', 'Natureza', 'Data da despesa', 'Descrição', 'Categoria', 'Pago por', 'Valor da despesa (R$)', 'Moeda original', 'Valor original',
      'Conversão', 'Estabelecimento', 'CPF/CNPJ do prestador', 'Valor da nota', 'Moeda da nota', 'Data da nota', 'SHA-256', 'Conferência do arquivo', 'Pendências',
    ],
    entradas.map(({ linha: l, arquivo, conferencia }) => [
      arquivo ?? '',
      l.beneficiario_nome ?? SEM_BENEFICIARIO,
      l.natureza_nome,
      dataBr(l.despesa_data),
      l.despesa_descricao,
      l.categoria,
      l.pago_por,
      numeroBr(l.valor),
      l.moeda_original,
      numeroBr(l.valor_original),
      l.conversao,
      l.comprovante?.estabelecimento ?? '',
      l.comprovante?.documento_emitente ?? '',
      numeroBr(l.comprovante?.valor ?? null),
      l.comprovante?.moeda ?? '',
      dataBr(l.comprovante?.data_documento ?? null),
      l.comprovante?.sha256 ?? '',
      conferencia,
      pendencias(l).join(', '),
    ])
  );
}

/** Texto que explica o pacote (e o que ele não faz). */
export function leiaMe(info: { pais: string; de: string; ate: string; geradoEm: string; despesas: number; comPendencia: number }): string {
  return [
    'PACOTE DE DESPESAS DEDUTÍVEIS',
    '',
    `País fiscal da casa: ${info.pais}`,
    `Período: ${dataBr(info.de)} a ${dataBr(info.ate)} (pela data da despesa)`,
    `Gerado em: ${dataBr(info.geradoEm)}`,
    `Despesas marcadas como dedutíveis: ${info.despesas} (${info.comPendencia} com pendência)`,
    '',
    'Arquivos:',
    '  resumo.csv      total por beneficiário e natureza, e o que falta em cada grupo',
    '  prestadores.csv quem recebeu (CPF/CNPJ), por beneficiário e natureza',
    '  indice.csv      uma linha por despesa e comprovante, com o caminho do arquivo,',
    '                  a conferência de integridade (SHA-256) e as pendências',
    '  <beneficiario>/<natureza>/  os comprovantes originais',
    '',
    'O que este pacote NÃO faz: não calcula limites de dedução, não aplica regras',
    'fiscais e não gera o arquivo de nenhum programa da Receita. É um apoio para',
    'conferir a declaração e reunir os comprovantes; a decisão final é sua e do',
    'seu contador. Os valores são os das despesas lançadas; o período vale pela',
    'data da despesa (parcelas de compras parceladas não são divididas entre anos).',
    '',
    'Este pacote contém CPF e dados pessoais. Envie só a quem precisa.',
    '',
  ].join('\r\n');
}

export const nomeDoPacoteFiscal = (casaId: number, de: string, ate: string) => `imposto-de-renda-casa-${casaId}-${de}-a-${ate}.zip`;

