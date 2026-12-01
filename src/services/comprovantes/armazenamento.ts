// Armazenamento dos comprovantes no S3 (AWS no PROD, S3 local no DEV).
// Plano: se-controle-workspace, docs/planos/comprovantes.md, seções 4 e 5.
//
// Sem bucket configurado (TCC, por exemplo), `configurado()` é falso e as
// rotas respondem 503. O app nunca recebe credencial: o back grava e emite
// URLs pré-assinadas de poucos minutos.

import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const VALIDADE_URL_SEGUNDOS = 300;

export type Armazenamento = {
  gravar(chave: string, bytes: Buffer, tipoConteudo: string, sha256Hex: string): Promise<void>;
  urlParaVer(chave: string, nomeDownload: string, tipoConteudo: string): Promise<string>;
  /** O arquivo inteiro (até 10 MB); lança se não existir. Usado na exportação. */
  ler(chave: string): Promise<Buffer>;
  /** Apaga o arquivo para sempre (descarte pedido pela pessoa ou fim da retenção). */
  apagar(chave: string): Promise<void>;
};

let cliente: S3Client | null = null;

export function configurado(): boolean {
  return Boolean(process.env.COMPROVANTES_S3_BUCKET && process.env.COMPROVANTES_S3_REGION);
}

function s3(): S3Client {
  if (!cliente) {
    const endpoint = process.env.COMPROVANTES_S3_ENDPOINT || undefined; // só no DEV
    const idChave = process.env.COMPROVANTES_S3_ACCESS_KEY_ID;
    const segredo = process.env.COMPROVANTES_S3_SECRET_ACCESS_KEY;
    cliente = new S3Client({
      region: process.env.COMPROVANTES_S3_REGION,
      ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
      // sem chaves no ambiente, o SDK usa a cadeia padrão da AWS
      ...(idChave && segredo ? { credentials: { accessKeyId: idChave, secretAccessKey: segredo } } : {}),
    });
  }
  return cliente;
}

export const armazenamentoS3: Armazenamento = {
  async gravar(chave, bytes, tipoConteudo, sha256Hex) {
    await s3().send(
      new PutObjectCommand({
        Bucket: process.env.COMPROVANTES_S3_BUCKET,
        Key: chave,
        Body: bytes,
        ContentType: tipoConteudo,
        // o S3 confere o SHA-256 recebido contra o que calculamos
        ChecksumSHA256: Buffer.from(sha256Hex, 'hex').toString('base64'),
        Metadata: { sha256: sha256Hex },
      })
    );
  },

  async ler(chave) {
    const r = await s3().send(new GetObjectCommand({ Bucket: process.env.COMPROVANTES_S3_BUCKET, Key: chave }));
    if (!r.Body) throw new Error('arquivo sem conteúdo');
    return Buffer.from(await r.Body.transformToByteArray());
  },

  async apagar(chave) {
    await s3().send(new DeleteObjectCommand({ Bucket: process.env.COMPROVANTES_S3_BUCKET, Key: chave }));
  },

  async urlParaVer(chave, nomeDownload, tipoConteudo) {
    return getSignedUrl(
      s3(),
      new GetObjectCommand({
        Bucket: process.env.COMPROVANTES_S3_BUCKET,
        Key: chave,
        ResponseContentType: tipoConteudo,
        // abre no navegador (imagem e PDF); o nome vale se a pessoa baixar
        ResponseContentDisposition: `inline; filename*=UTF-8''${encodeURIComponent(nomeDownload)}`,
      }),
      { expiresIn: VALIDADE_URL_SEGUNDOS }
    );
  },
};
