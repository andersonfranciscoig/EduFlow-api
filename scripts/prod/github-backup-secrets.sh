#!/usr/bin/env bash
# =============================================================================
#  Põe nos Secrets do repositório (GitHub) o que o workflow "Cópias de segurança" precisa.
#  Lê de secrets-prod/ e envia com `gh secret set` (os valores nunca aparecem no ecrã).
#
#  Uso: bash scripts/prod/github-backup-secrets.sh
#  Antes: secrets-prod/provisioner/uploadthing.token com o token da app do UploadThing das cópias.
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")/../.."
S=secrets-prod
URL=$(sed -n 's/^PROVISIONER_DATABASE_URL=//p' "$S/render-env.txt")
[ -n "$URL" ] || { echo "✗ falta PROVISIONER_DATABASE_URL em $S/render-env.txt"; exit 1; }
for f in server-credentials.key backup.key uploadthing.token; do
  [ -s "$S/provisioner/$f" ] || { echo "✗ falta $S/provisioner/$f"; exit 1; }
done
printf '%s' "$URL" | gh secret set PROD_PROVISIONER_DATABASE_URL
gh secret set PROD_SERVER_CREDENTIALS_KEY < "$S/provisioner/server-credentials.key"
gh secret set PROD_BACKUP_KEY < "$S/provisioner/backup.key"
tr -d '\r\n' < "$S/provisioner/uploadthing.token" | gh secret set BACKUP_UPLOADTHING_TOKEN
echo "✓ 4 segredos guardados. Teste agora: GitHub → Actions → Cópias de segurança → Run workflow"
