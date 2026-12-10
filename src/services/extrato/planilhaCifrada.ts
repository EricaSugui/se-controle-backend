// Abre planilha do Office protegida por senha (a fatura do BTG vem assim).
// Segue a especificação MS-OFFCRYPTO: o .xlsx cifrado é um contêiner OLE com
// EncryptionInfo (como a chave foi derivada) e EncryptedPackage (o .xlsx de
// verdade, cifrado). Cobre os dois formatos de senha do .xlsx:
// - Agile (versão 4.4, Excel 2010 em diante): é o do BTG;
// - Standard (versões 2.2, 3.2 e 4.2, Excel 2007).
// O .xls antigo (RC4) não entra. Usa o crypto do Node e o leitor de contêiner
// do próprio SheetJS: sem dependência nova.
//
// Senha: só abre o arquivo em memória; nunca é gravada nem registrada em log.

import { createDecipheriv, createHash } from 'crypto';
import * as XLSX from 'xlsx';

export class SenhaIncorreta extends Error {
  constructor() {
    super('A senha não abriu o arquivo');
    this.name = 'SenhaIncorreta';
  }
}

export class CifraNaoSuportada extends Error {
  constructor(detalhe: string) {
    super(`Planilha protegida num formato que o Tenência ainda não abre (${detalhe})`);
    this.name = 'CifraNaoSuportada';
  }
}

type Cfb = ReturnType<typeof XLSX.CFB.read>;

function fluxo(cfb: Cfb, nome: string): Buffer | null {
  const entrada = XLSX.CFB.find(cfb, nome);
  return entrada?.content ? Buffer.from(entrada.content as Uint8Array) : null;
}

/** O contêiner tem o pacote cifrado do Office (e não é um .xls comum). */
export function ehPlanilhaCifrada(bytes: Buffer): boolean {
  try {
    const cfb = XLSX.CFB.read(bytes, { type: 'buffer' });
    return fluxo(cfb, 'EncryptionInfo') != null && fluxo(cfb, 'EncryptedPackage') != null;
  } catch {
    return false;
  }
}

/** Os bytes do .xlsx aberto. SenhaIncorreta se a senha não confere. */
export function abrirPlanilhaCifrada(bytes: Buffer, senha: string): Buffer {
  const cfb = XLSX.CFB.read(bytes, { type: 'buffer' });
  const info = fluxo(cfb, 'EncryptionInfo');
  const pacote = fluxo(cfb, 'EncryptedPackage');
  if (!info || !pacote) throw new CifraNaoSuportada('sem pacote cifrado');
  const maior = info.readUInt16LE(0);
  const menor = info.readUInt16LE(2);
  if (maior === 4 && menor === 4) return abrirAgile(info, pacote, senha);
  if ((maior === 2 || maior === 3 || maior === 4) && menor === 2) return abrirStandard(info, pacote, senha);
  throw new CifraNaoSuportada(`versão ${maior}.${menor}`);
}

const hash = (algoritmo: string, ...partes: Buffer[]) => {
  const h = createHash(algoritmo);
  for (const p of partes) h.update(p);
  return h.digest();
};

const uint32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
};

/** Tamanho real do pacote: os 8 primeiros bytes (só os 4 baixos importam aqui). */
const tamanhoDoPacote = (pacote: Buffer) => pacote.readUInt32LE(0);

function decifrar(algoritmo: string, chave: Buffer, iv: Buffer | null, dados: Buffer): Buffer {
  const d = createDecipheriv(algoritmo, chave, iv);
  d.setAutoPadding(false);
  return Buffer.concat([d.update(dados), d.final()]);
}

// ---------------------------------------------------------------- Agile ----

const NOME_HASH: Record<string, string> = { SHA1: 'sha1', 'SHA-1': 'sha1', SHA256: 'sha256', SHA384: 'sha384', SHA512: 'sha512' };

function atributos(xml: string, elemento: string): Record<string, string> {
  const m = xml.match(new RegExp(`<(?:\\w+:)?${elemento}\\b([^>]*)>`));
  if (!m) throw new CifraNaoSuportada(`sem ${elemento}`);
  const saida: Record<string, string> = {};
  for (const a of m[1].matchAll(/(\w+)="([^"]*)"/g)) saida[a[1]] = a[2];
  return saida;
}

function parametros(attr: Record<string, string>) {
  const algoritmoHash = NOME_HASH[attr.hashAlgorithm];
  if (!algoritmoHash) throw new CifraNaoSuportada(`hash ${attr.hashAlgorithm}`);
  if (attr.cipherAlgorithm !== 'AES' || attr.cipherChaining !== 'ChainingModeCBC') {
    throw new CifraNaoSuportada(`cifra ${attr.cipherAlgorithm}/${attr.cipherChaining}`);
  }
  const bitsDaChave = Number(attr.keyBits);
  return {
    hash: algoritmoHash,
    cifra: `aes-${bitsDaChave}-cbc`,
    bytesDaChave: bitsDaChave / 8,
    bloco: Number(attr.blockSize),
    sal: Buffer.from(attr.saltValue, 'base64'),
  };
}

/** Ajusta ao tamanho: corta, ou completa com 0x36 (como a especificação manda). */
function noTamanho(b: Buffer, tamanho: number): Buffer {
  if (b.length >= tamanho) return b.subarray(0, tamanho);
  return Buffer.concat([b, Buffer.alloc(tamanho - b.length, 0x36)]);
}

const BLOCO_ENTRADA_DO_VERIFICADOR = Buffer.from('fea7d2763b4b9e79', 'hex');
const BLOCO_HASH_DO_VERIFICADOR = Buffer.from('d7aa0f6d3061344e', 'hex');
const BLOCO_DA_CHAVE = Buffer.from('146e0be7abacd0d6', 'hex');
const SEGMENTO = 4096;

function abrirAgile(info: Buffer, pacote: Buffer, senha: string): Buffer {
  // 8 bytes: versão (4) e reservado (4); depois, o XML
  const xml = info.subarray(8).toString('utf8');
  const dados = parametros(atributos(xml, 'keyData'));
  const chaveAttr = atributos(xml, 'encryptedKey');
  const senhaP = parametros(chaveAttr);
  const voltas = Number(chaveAttr.spinCount);

  let h = hash(senhaP.hash, senhaP.sal, Buffer.from(senha, 'utf16le'));
  for (let i = 0; i < voltas; i++) h = hash(senhaP.hash, uint32(i), h);
  const chaveDoBloco = (bloco: Buffer) => noTamanho(hash(senhaP.hash, h, bloco), senhaP.bytesDaChave);
  const abrir = (bloco: Buffer, campo: string) =>
    decifrar(senhaP.cifra, chaveDoBloco(bloco), senhaP.sal, Buffer.from(chaveAttr[campo], 'base64'));

  const entrada = abrir(BLOCO_ENTRADA_DO_VERIFICADOR, 'encryptedVerifierHashInput').subarray(0, senhaP.sal.length);
  const esperado = abrir(BLOCO_HASH_DO_VERIFICADOR, 'encryptedVerifierHashValue');
  const calculado = hash(senhaP.hash, entrada);
  if (!esperado.subarray(0, calculado.length).equals(calculado)) throw new SenhaIncorreta();

  const chave = abrir(BLOCO_DA_CHAVE, 'encryptedKeyValue').subarray(0, dados.bytesDaChave);
  const tamanho = tamanhoDoPacote(pacote);
  const cifrado = pacote.subarray(8);
  const partes: Buffer[] = [];
  for (let i = 0, inicio = 0; inicio < cifrado.length; i++, inicio += SEGMENTO) {
    const iv = noTamanho(hash(dados.hash, dados.sal, uint32(i)), dados.bloco);
    const trecho = cifrado.subarray(inicio, Math.min(inicio + SEGMENTO, cifrado.length));
    partes.push(decifrar(dados.cifra, chave, iv, trecho));
  }
  return Buffer.concat(partes).subarray(0, tamanho);
}

// ------------------------------------------------------------- Standard ----

const AES = { 0x660e: 128, 0x660f: 192, 0x6610: 256 } as Record<number, number>;

function abrirStandard(info: Buffer, pacote: Buffer, senha: string): Buffer {
  // versão (4), flags (4), tamanho do cabeçalho (4), cabeçalho, verificador
  const tamanhoCabecalho = info.readUInt32LE(8);
  const cabecalho = info.subarray(12, 12 + tamanhoCabecalho);
  const bits = AES[cabecalho.readUInt32LE(8)];
  if (!bits) throw new CifraNaoSuportada(`algoritmo 0x${cabecalho.readUInt32LE(8).toString(16)}`);
  const v = info.subarray(12 + tamanhoCabecalho);
  const tamanhoSal = v.readUInt32LE(0);
  const sal = v.subarray(4, 4 + tamanhoSal);
  const verificadorCifrado = v.subarray(4 + tamanhoSal, 20 + tamanhoSal);
  const tamanhoHash = v.readUInt32LE(20 + tamanhoSal);
  const hashCifrado = v.subarray(24 + tamanhoSal, 24 + tamanhoSal + 32);

  let h = hash('sha1', sal, Buffer.from(senha, 'utf16le'));
  for (let i = 0; i < 50000; i++) h = hash('sha1', uint32(i), h);
  const final = hash('sha1', h, uint32(0));
  const x = (byte: number) => {
    const b = Buffer.alloc(64, byte);
    for (let i = 0; i < final.length; i++) b[i] ^= final[i];
    return hash('sha1', b);
  };
  const chave = Buffer.concat([x(0x36), x(0x5c)]).subarray(0, bits / 8);
  const cifra = `aes-${bits}-ecb`;

  const verificador = decifrar(cifra, chave, null, verificadorCifrado);
  const hashDoVerificador = decifrar(cifra, chave, null, hashCifrado).subarray(0, tamanhoHash);
  if (!hash('sha1', verificador).equals(hashDoVerificador)) throw new SenhaIncorreta();

  const cifrado = pacote.subarray(8);
  const util = cifrado.subarray(0, cifrado.length - (cifrado.length % 16));
  return decifrar(cifra, chave, null, util).subarray(0, tamanhoDoPacote(pacote));
}
