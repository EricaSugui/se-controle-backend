// Arquivo do comprovante: tipo conferido pelos bytes, SHA-256 e chave no
// bucket. Funções puras, sem rede. Plano: se-controle-workspace,
// docs/planos/comprovantes.md, seção 4.

import { createHash, randomUUID } from 'crypto';

export const TAMANHO_MAXIMO_COMPROVANTE = 10 * 1024 * 1024; // 10 MB, já decodificado

export type TipoComprovante = { tipo_conteudo: string; extensao: string };

const ASSINATURAS: { tipo: TipoComprovante; confere: (b: Buffer) => boolean }[] = [
  { tipo: { tipo_conteudo: 'image/jpeg', extensao: 'jpg' }, confere: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    tipo: { tipo_conteudo: 'image/png', extensao: 'png' },
    confere: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  {
    tipo: { tipo_conteudo: 'image/webp', extensao: 'webp' },
    confere: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  },
  // HEIC/HEIF (fotos do iPhone): "ftyp" no byte 4 e uma marca da família
  {
    tipo: { tipo_conteudo: 'image/heic', extensao: 'heic' },
    confere: (b) => b.subarray(4, 8).toString('latin1') === 'ftyp' && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(b.subarray(8, 12).toString('latin1')),
  },
  { tipo: { tipo_conteudo: 'application/pdf', extensao: 'pdf' }, confere: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-' },
];

/** Tipo do arquivo pelos próprios bytes; o nome e o tipo informados não valem. null se não for aceito. */
export function tipoPelosBytes(bytes: Buffer): TipoComprovante | null {
  return ASSINATURAS.find((a) => a.confere(bytes))?.tipo ?? null;
}

export function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Onde o arquivo fica no bucket. Sem nome original nem dado pessoal: o nome
 * do arquivo pode trazer CPF. A casa entra para facilitar auditoria e
 * política por prefixo.
 */
export function chaveDoArquivo(casaId: number, extensao: string): string {
  return `casas/${casaId}/${randomUUID()}.${extensao}`;
}

/** Nome para o download: o original, sem caminho nem caractere de controle; senão, um genérico. */
export function nomeParaDownload(nomeOriginal: string | null, extensao: string): string {
  const limpo = (nomeOriginal ?? '')
    .replace(/[\\/\u0000-\u001f"]/g, '_')
    .trim()
    .slice(0, 200);
  return limpo || `comprovante.${extensao}`;
}
