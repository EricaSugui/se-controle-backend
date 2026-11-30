// Leitor mínimo de ZIP para os testes: lê o diretório central e devolve
// nome → conteúdo. Só para conferir pacotes gerados pelo back; não é usado em
// produção. (Os tamanhos só estão no diretório central: o archiver usa data
// descriptor nos cabeçalhos locais.)

import { inflateRawSync } from 'zlib';

export function lerZip(zip: Buffer): Record<string, Buffer> {
  const fim = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const total = zip.readUInt16LE(fim + 10);
  let p = zip.readUInt32LE(fim + 16);
  const arquivos: Record<string, Buffer> = {};
  for (let i = 0; i < total; i++) {
    const metodo = zip.readUInt16LE(p + 10);
    const tamanho = zip.readUInt32LE(p + 20);
    const tamanhoNome = zip.readUInt16LE(p + 28);
    const extra = zip.readUInt16LE(p + 30);
    const comentario = zip.readUInt16LE(p + 32);
    const local = zip.readUInt32LE(p + 42);
    const nome = zip.subarray(p + 46, p + 46 + tamanhoNome).toString('utf8');
    const inicio = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const dados = zip.subarray(inicio, inicio + tamanho);
    arquivos[nome] = metodo === 8 ? inflateRawSync(dados) : Buffer.from(dados);
    p += 46 + tamanhoNome + extra + comentario;
  }
  return arquivos;
}
