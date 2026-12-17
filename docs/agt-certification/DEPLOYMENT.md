# Instalação do contexto fiscal

Nada disto foi aplicado em produção. Os passos são para quando o PR final for aprovado.

1. **Permissões da plataforma:** voltar a aplicar `infra/db/grants.sql`. O `school-api` passa a ler `nif`, `province`, `municipality` e `address` de `schools`.
2. **Chave do cofre:** correr `bash scripts/prod/gen-secrets.sh` (cria só o que falta) e carregar `secrets-prod/school-api/fiscal-credentials.key` como Secret File do `eduflow-school-api`:
   - ficheiro `/etc/secrets/fiscal-credentials.key`;
   - variável `FISCAL_CREDENTIALS_PRIVATE_KEY_FILE` com esse caminho;
   - uma cópia guardada fora do servidor. **Se a chave se perder, as credenciais guardadas ficam ilegíveis.**
3. **Migração `0059_fiscal_context`:** aplicada pelo `provisioner` a cada colégio. Só cria tabelas.
4. **Desenvolvimento:** `pnpm setup` gera `secrets/fiscal-credentials.key` e nunca a substitui.

Sem o passo 2 o serviço funciona, mas recusa guardar credenciais (`VAULT_UNAVAILABLE`).

O `render.yaml` não foi alterado. Juntar-lhe a variável é uma decisão de produção.
