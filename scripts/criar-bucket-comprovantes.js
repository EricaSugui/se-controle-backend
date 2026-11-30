// Cria o bucket de comprovantes do DEV (S3 local) como o do PROD:
// versionamento e Object Lock em modo governança. Idempotente. Só para o DEV:
// o bucket do PROD é criado na AWS (docs/planos/comprovantes.md, seção 7).

const {
  S3Client,
  CreateBucketCommand,
  HeadBucketCommand,
  PutObjectLockConfigurationCommand,
} = require('@aws-sdk/client-s3');

const { COMPROVANTES_S3_ENDPOINT, COMPROVANTES_S3_REGION, COMPROVANTES_S3_BUCKET } = process.env;
if (!COMPROVANTES_S3_ENDPOINT || !/127\.0\.0\.1|localhost/.test(COMPROVANTES_S3_ENDPOINT)) {
  console.error('Este script só cria bucket no S3 local (COMPROVANTES_S3_ENDPOINT local).');
  process.exit(1);
}

const s3 = new S3Client({
  endpoint: COMPROVANTES_S3_ENDPOINT,
  region: COMPROVANTES_S3_REGION,
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.COMPROVANTES_S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.COMPROVANTES_S3_SECRET_ACCESS_KEY,
  },
});

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // o S3 local leva alguns segundos para subir: tenta por até 30 s
  for (let tentativa = 1; ; tentativa++) {
    try {
      await s3.send(new HeadBucketCommand({ Bucket: COMPROVANTES_S3_BUCKET }));
      console.log(`Bucket ${COMPROVANTES_S3_BUCKET} já existe.`);
      return;
    } catch (e) {
      const status = e.$metadata?.httpStatusCode;
      if (status === 404 || e.name === 'NotFound' || e.name === 'NoSuchBucket') break; // não existe: cria
      if (tentativa >= 30) throw e;
      await esperar(1000);
    }
  }
  // Object Lock só pode ser ligado na criação (e liga o versionamento junto)
  await s3.send(new CreateBucketCommand({ Bucket: COMPROVANTES_S3_BUCKET, ObjectLockEnabledForBucket: true }));
  // no DEV, retenção curta: dá para limpar o MinIO sem esperar anos
  await s3.send(
    new PutObjectLockConfigurationCommand({
      Bucket: COMPROVANTES_S3_BUCKET,
      ObjectLockConfiguration: {
        ObjectLockEnabled: 'Enabled',
        Rule: { DefaultRetention: { Mode: 'GOVERNANCE', Days: 1 } },
      },
    })
  );
  console.log(`Bucket ${COMPROVANTES_S3_BUCKET} criado (versionamento + Object Lock em governança, 1 dia no DEV).`);
})().catch((e) => {
  console.error('Erro ao criar o bucket:', e.message);
  process.exit(1);
});
