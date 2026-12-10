// Só para testes: cifra um .xlsx como o Office faz (MS-OFFCRYPTO), nos formatos
// Agile e Standard, para conferir a leitura em planilhaCifrada.ts sem guardar
// arquivo real. O caminho inverso do leitor, passo a passo.

import { createCipheriv, createHash, randomBytes } from 'crypto';
import * as XLSX from 'xlsx';

const sha1 = (...partes: Buffer[]) => {
  const h = createHash('sha1');
  for (const p of partes) h.update(p);
  return h.digest();
};
const uint32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
};
const uint64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
};
const completar = (b: Buffer, multiplo: number) =>
  b.length % multiplo === 0 ? b : Buffer.concat([b, Buffer.alloc(multiplo - (b.length % multiplo))]);
const noTamanho = (b: Buffer, n: number) => (b.length >= n ? b.subarray(0, n) : Buffer.concat([b, Buffer.alloc(n - b.length, 0x36)]));
function cifrar(algoritmo: string, chave: Buffer, iv: Buffer | null, dados: Buffer) {
  const c = createCipheriv(algoritmo, chave, iv);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(completar(dados, 16)), c.final()]);
}

function conteiner(info: Buffer, pacote: Buffer): Buffer {
  const cfb = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(cfb, '/EncryptionInfo', info);
  XLSX.CFB.utils.cfb_add(cfb, '/EncryptedPackage', pacote);
  return Buffer.from(XLSX.CFB.write(cfb, { type: 'buffer' }) as Uint8Array);
}

export function cifrarAgile(xlsx: Buffer, senha: string, voltas = 100000): Buffer {
  const salDados = randomBytes(16);
  const salSenha = randomBytes(16);
  const chave = randomBytes(16);

  let h = sha1(salSenha, Buffer.from(senha, 'utf16le'));
  for (let i = 0; i < voltas; i++) h = sha1(uint32(i), h);
  const chaveDoBloco = (hex: string) => noTamanho(sha1(h, Buffer.from(hex, 'hex')), 16);

  const entrada = randomBytes(16);
  const encEntrada = cifrar('aes-128-cbc', chaveDoBloco('fea7d2763b4b9e79'), salSenha, entrada);
  const encHash = cifrar('aes-128-cbc', chaveDoBloco('d7aa0f6d3061344e'), salSenha, sha1(entrada));
  const encChave = cifrar('aes-128-cbc', chaveDoBloco('146e0be7abacd0d6'), salSenha, chave);

  const comuns = 'blockSize="16" keyBits="128" hashSize="20" cipherAlgorithm="AES" cipherChaining="ChainingModeCBC" hashAlgorithm="SHA1"';
  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<encryption xmlns="http://schemas.microsoft.com/office/2006/encryption" xmlns:p="http://schemas.microsoft.com/office/2006/keyEncryptor/password">' +
    `<keyData saltSize="16" ${comuns} saltValue="${salDados.toString('base64')}"/>` +
    '<keyEncryptors><keyEncryptor uri="http://schemas.microsoft.com/office/2006/keyEncryptor/password">' +
    `<p:encryptedKey spinCount="${voltas}" saltSize="16" ${comuns} saltValue="${salSenha.toString('base64')}" ` +
    `encryptedVerifierHashInput="${encEntrada.toString('base64')}" encryptedVerifierHashValue="${encHash.toString('base64')}" ` +
    `encryptedKeyValue="${encChave.toString('base64')}"/></keyEncryptor></keyEncryptors></encryption>`;
  const info = Buffer.concat([Buffer.from([4, 0, 4, 0]), uint32(0x40), Buffer.from(xml, 'utf8')]);

  const partes = [uint64(xlsx.length)];
  for (let i = 0, inicio = 0; inicio < xlsx.length; i++, inicio += 4096) {
    const iv = noTamanho(sha1(salDados, uint32(i)), 16);
    partes.push(cifrar('aes-128-cbc', chave, iv, xlsx.subarray(inicio, inicio + 4096)));
  }
  return conteiner(info, Buffer.concat(partes));
}

export function cifrarStandard(xlsx: Buffer, senha: string): Buffer {
  const sal = randomBytes(16);
  let h = sha1(sal, Buffer.from(senha, 'utf16le'));
  for (let i = 0; i < 50000; i++) h = sha1(uint32(i), h);
  const final = sha1(h, uint32(0));
  const x = (byte: number) => {
    const b = Buffer.alloc(64, byte);
    for (let i = 0; i < final.length; i++) b[i] ^= final[i];
    return sha1(b);
  };
  const chave = Buffer.concat([x(0x36), x(0x5c)]).subarray(0, 16);

  const csp = Buffer.from('Microsoft Enhanced RSA and AES Cryptographic Provider\0', 'utf16le');
  const cabecalho = Buffer.concat([
    uint32(0x24), uint32(0), uint32(0x660e), uint32(0x8004), uint32(128), uint32(0x18), uint32(0), uint32(0), csp,
  ]);
  const verificador = randomBytes(16);
  const info = Buffer.concat([
    Buffer.from([3, 0, 2, 0]), uint32(0x24), uint32(cabecalho.length), cabecalho,
    uint32(16), sal, cifrar('aes-128-ecb', chave, null, verificador),
    uint32(20), cifrar('aes-128-ecb', chave, null, sha1(verificador)),
  ]);
  const pacote = Buffer.concat([uint64(xlsx.length), cifrar('aes-128-ecb', chave, null, xlsx)]);
  return conteiner(info, pacote);
}
