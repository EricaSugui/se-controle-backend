// Teste de compatibilidade do armazenamento S3 (fase B). Roda os mesmos passos
// que o back usa com o armazenamento configurado em COMPROVANTES_S3_*: grava
// com SHA-256, lê, confere o hash recusado, gera o link e abre, e apaga.
//
//   DEV (R2 ou RustFS):  npm run comprovantes:compat
//
// Não imprime chaves. Grava só um objeto de teste (prefixo "_teste/") e o apaga.

import { createHash, randomUUID } from 'crypto';
import { armazenamentoS3, configurado } from '../services/comprovantes/armazenamento';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`teste de compatibilidade ${Date.now()}`)]);
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

let falhas = 0;
function confere(nome: string, ok: boolean, detalhe: unknown = '') {
  if (!ok) falhas++;
  console.log(`${ok ? 'OK   ' : 'FALHA'} ${nome}${detalhe !== '' ? ` → ${typeof detalhe === 'string' ? detalhe : JSON.stringify(detalhe)}` : ''}`);
}

async function main() {
  if (!configurado()) throw new Error('Defina COMPROVANTES_S3_BUCKET e COMPROVANTES_S3_REGION (e as chaves) no .env.dev.');
  const onde = process.env.COMPROVANTES_S3_ENDPOINT ? new URL(process.env.COMPROVANTES_S3_ENDPOINT).host : 'AWS S3 (padrão)';
  console.log(`Armazenamento: ${onde}, bucket ${process.env.COMPROVANTES_S3_BUCKET}\n`);

  const chave = `_teste/${randomUUID()}.jpg`;
  const hash = sha256(JPEG);

  try {
    await armazenamentoS3.gravar(chave, JPEG, 'image/jpeg', hash);
    confere('grava com ChecksumSHA256', true);
  } catch (e) {
    confere('grava com ChecksumSHA256', false, (e as Error).message);
    throw new Error('Sem gravar não dá para continuar.');
  }

  try {
    const lido = await armazenamentoS3.ler(chave);
    confere('lê de volta o mesmo conteúdo (SHA-256 igual)', sha256(lido) === hash);
  } catch (e) {
    confere('lê de volta', false, (e as Error).message);
  }

  // o armazenamento precisa recusar um hash que não bate (integridade)
  const outra = `_teste/${randomUUID()}.jpg`;
  try {
    await armazenamentoS3.gravar(outra, JPEG, 'image/jpeg', sha256(Buffer.from('outro conteúdo')));
    confere('recusa gravação com SHA-256 que não bate', false, 'aceitou um hash errado');
    await armazenamentoS3.apagar(outra);
  } catch {
    confere('recusa gravação com SHA-256 que não bate', true);
  }

  try {
    const url = await armazenamentoS3.urlParaVer(chave, 'nota teste.jpg', 'image/jpeg');
    const r = await fetch(url);
    const tipo = r.headers.get('content-type') ?? '';
    const disp = r.headers.get('content-disposition') ?? '';
    const corpo = Buffer.from(await r.arrayBuffer());
    confere('link temporário abre (200)', r.status === 200, r.status);
    confere('o link entrega o mesmo conteúdo', sha256(corpo) === hash);
    confere('Content-Type pedido no link (image/jpeg)', tipo.startsWith('image/jpeg'), tipo);
    confere('Content-Disposition pedido no link (abre no navegador, com o nome)', /inline/.test(disp) && /nota/.test(decodeURIComponent(disp)), disp);
  } catch (e) {
    confere('link temporário', false, (e as Error).message);
  }

  try {
    await armazenamentoS3.apagar(chave);
    let sumiu = false;
    try {
      await armazenamentoS3.ler(chave);
    } catch {
      sumiu = true;
    }
    confere('apaga e o objeto some (sem versões guardadas)', sumiu);
    await armazenamentoS3.apagar(chave); // apagar de novo não pode dar erro
    confere('apagar de novo não dá erro', true);
  } catch (e) {
    confere('apagar', false, (e as Error).message);
  }

  console.log(falhas === 0 ? '\nTUDO OK: compatível.' : `\n${falhas} FALHA(S): ver acima.`);
  process.exit(falhas === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
