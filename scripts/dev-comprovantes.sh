#!/usr/bin/env bash
#
# Comprovantes no DEV local: um S3 local (RustFS, em Docker) no lugar da AWS.
# (O MinIO deixou de publicar imagens abertas em 2025; o RustFS é um S3
# compatível, licença Apache, com versionamento e Object Lock.)
#
#   npm run comprovantes:start   → sobe o S3 local (ou reaproveita), grava as
#                                  variáveis COMPROVANTES_S3_* no .env.dev e
#                                  cria o bucket com versionamento e Object
#                                  Lock em modo governança, como no PROD
#   npm run comprovantes:stop    → para o container, MANTENDO os arquivos
#   npm run comprovantes:status  → estado
#
# As credenciais abaixo são só do S3 local (não são segredo e não valem
# em nenhum outro lugar). Plano: se-controle-workspace,
# docs/planos/comprovantes.md, seção 5.

set -euo pipefail

ACAO="${1:-start}"
cd "$(dirname "$0")/.."

IMAGEM="rustfs/rustfs:latest"
CONTAINER="se-controle-s3-local"
VOLUME="se-controle-s3-local-dados"
USUARIO="s3-dev"
SENHA="s3-dev-local-senha"
BUCKET="se-controle-comprovantes-dev"
PORTA=9000

# Atualiza (ou acrescenta) VAR=valor no .env.dev, sem tocar no resto.
definir_var() {
  local var="$1" valor="$2"
  [ -f .env.dev ] || { echo ".env.dev não encontrado"; exit 1; }
  ARQ=".env.dev" VAR="$var" VAL="$valor" node -e '
    const fs = require("fs");
    const { ARQ, VAR, VAL } = process.env;
    let s = fs.readFileSync(ARQ, "utf8");
    const re = new RegExp(`^${VAR}=.*$`, "m");
    s = re.test(s) ? s.replace(re, `${VAR}=${VAL}`) : s.replace(/\n?$/, `\n${VAR}=${VAL}\n`);
    fs.writeFileSync(ARQ, s);
  '
}

case "$ACAO" in
  start)
    docker info > /dev/null 2>&1 || { echo "Docker não está rodando. Abra o Docker Desktop."; exit 1; }
    if docker ps --format '{{.Names}}' | grep -qx "$CONTAINER"; then
      echo "S3 local já está rodando."
    elif docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER"; then
      docker start "$CONTAINER" > /dev/null
      echo "S3 local religado."
    else
      docker run -d --name "$CONTAINER" -p "$PORTA:9000" -p 9001:9001 \
        -v "$VOLUME:/data" \
        -e RUSTFS_ACCESS_KEY="$USUARIO" -e RUSTFS_SECRET_KEY="$SENHA" \
        -e RUSTFS_CONSOLE_ENABLE=true \
        "$IMAGEM" > /dev/null
      echo "S3 local criado (console em http://localhost:9001)."
    fi

    definir_var COMPROVANTES_S3_ENDPOINT "http://127.0.0.1:$PORTA"
    definir_var COMPROVANTES_S3_REGION "us-east-1"
    definir_var COMPROVANTES_S3_BUCKET "$BUCKET"
    definir_var COMPROVANTES_S3_ACCESS_KEY_ID "$USUARIO"
    definir_var COMPROVANTES_S3_SECRET_ACCESS_KEY "$SENHA"

    # cria o bucket (idempotente); o script espera o S3 local responder
    node -r dotenv/config scripts/criar-bucket-comprovantes.js dotenv_config_path=.env.dev
    ;;
  stop)
    docker stop "$CONTAINER" > /dev/null && echo "S3 local parado (arquivos mantidos no volume $VOLUME)."
    ;;
  status)
    docker ps -a --filter "name=$CONTAINER" --format '{{.Names}}: {{.Status}}'
    ;;
  *)
    echo "uso: $0 start|stop|status"; exit 1
    ;;
esac
