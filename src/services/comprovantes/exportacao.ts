// Exportação dos comprovantes para o contador (P3, C3): ZIP com os arquivos
// originais e um índice em CSV que liga cada arquivo à despesa. Plano:
// se-controle-workspace, docs/planos/comprovantes.md, seção 12.
//
// Este arquivo é só regra pura (nome no ZIP, CSV); a busca e o ZIP em fluxo
// ficam em servico.ts.

export const LIMITE_ARQUIVOS = 1000;
export const LIMITE_BYTES = 500 * 1024 * 1024;

export type LinhaExportacao = {
  id: number;
  chave_arquivo: string;
  nome_original: string | null;
  tipo_conteudo: string;
  tamanho_bytes: number;
  sha256: string;
  valor: number | null;
  moeda: string | null;
  data_documento: string | null;
  estabelecimento: string | null;
  documento_emitente: string | null;
  observacao: string | null;
  chave_acesso?: string | null;
  etiquetas?: string[];
  enviado_em: string; // AAAA-MM-DD, no fuso de São Paulo
  enviado_por: string | null;
  /** Só no pacote "meus comprovantes", que junta casas. */
  casa?: string | null;
  /** false = arquivado (só entra no pacote com "incluir arquivados"). */
  ativo?: boolean;
  despesa_id: number | null;
  despesa_data: string | null;
  despesa_descricao: string | null;
  categoria: string | null;
  responsavel: string | null;
  despesa_valor: number | null; // total em reais
  moeda_original: string | null;
  valor_original: number | null;
  conversao: string | null;
  /** Data que decide o período: a da despesa, senão a da nota, senão a do envio. */
  data_referencia: string;
};

export type Conferencia = 'ok' | 'ARQUIVO ALTERADO' | 'ARQUIVO AUSENTE';

const EXTENSOES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'application/pdf': 'pdf',
};

/** Texto seguro para nome de arquivo: sem acento, minúsculo, hifens, até 40 letras. */
export function slug(texto: string | null): string {
  const s = (texto ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return s || 'sem-nome';
}

/** "2026-11-25_padaria-sol_67.jpg": data, estabelecimento e id (que nunca repete). Sem CPF nem nome de arquivo. */
export function nomeNoZip(l: Pick<LinhaExportacao, 'id' | 'data_referencia' | 'estabelecimento' | 'despesa_descricao' | 'tipo_conteudo'>): string {
  const extensao = EXTENSOES[l.tipo_conteudo] ?? 'bin';
  return `${l.data_referencia}_${slug(l.estabelecimento ?? l.despesa_descricao)}_${l.id}.${extensao}`;
}

const dataBr = (iso: string | null) => (iso ? iso.slice(0, 10).split('-').reverse().join('/') : '');
const numeroBr = (n: number | null) => (n == null ? '' : n.toFixed(2).replace('.', ','));

/**
 * Texto livre no CSV: aspas quando precisa e, contra "injeção de fórmula",
 * apóstrofo antes de = + - @ (o estabelecimento vem de quem digitou).
 */
export function campoCsv(valor: string | number | null | undefined): string {
  let t = valor == null ? '' : String(valor);
  if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
  return /[";\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

export const CABECALHO_CSV = [
  'Arquivo', 'Data', 'Estabelecimento', 'Valor da nota', 'Moeda da nota',
  'Despesa (id)', 'Data da despesa', 'Descrição da despesa', 'Categoria', 'Responsável', 'Valor da despesa (R$)',
  'Moeda original', 'Valor original', 'Conversão', 'Observação', 'Enviado por', 'Enviado em', 'SHA-256', 'Conferência do arquivo', 'Situação', 'Chave de acesso (NFC-e)', 'Etiquetas', 'Pasta(s)',
];

/**
 * Índice em CSV para abrir no Excel em português: separador ";", vírgula
 * decimal, datas dd/mm/aaaa, UTF-8 com BOM. Uma linha por arquivo, na ordem
 * dada.
 */
export function csvDoIndice(linhas: { linha: LinhaExportacao; arquivo: string; conferencia: Conferencia; pastas?: string[] }[]): string {
  // a coluna da casa só existe no pacote que junta casas
  const comCasa = linhas.some(({ linha }) => linha.casa);
  const cabecalho = comCasa ? [...CABECALHO_CSV, 'Casa'] : CABECALHO_CSV;
  const registros = linhas.map(({ linha: l, arquivo, conferencia, pastas }) =>
    [
      arquivo,
      dataBr(l.data_referencia),
      l.estabelecimento,
      numeroBr(l.valor),
      l.moeda,
      l.despesa_id,
      dataBr(l.despesa_data),
      l.despesa_descricao,
      l.categoria,
      l.responsavel,
      numeroBr(l.despesa_valor),
      l.moeda_original,
      numeroBr(l.valor_original),
      l.conversao === 'estimada' ? 'estimada' : l.conversao === 'confirmada' ? 'confirmada' : '',
      l.observacao,
      l.enviado_por,
      dataBr(l.enviado_em),
      l.sha256,
      conferencia,
      l.ativo === false ? 'arquivado' : 'ativo',
      l.chave_acesso ?? '',
      (l.etiquetas ?? []).join(' | '),
      (pastas ?? []).join(' | '),
      ...(comCasa ? [l.casa ?? ''] : []),
    ].map(campoCsv).join(';')
  );
  return `﻿${[cabecalho.map(campoCsv).join(';'), ...registros].join('\r\n')}\r\n`;
}

/** "comprovantes-casa-2026-11-01-a-2026-11-30.zip" */
export function nomeDoPacote(casaId: number, de: string, ate: string): string {
  return `comprovantes-casa-${casaId}-${de}-a-${ate}.zip`;
}
