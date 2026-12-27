# Cópias de segurança (L2)

Sem custos: o Render só tem workers pagos, por isso as cópias correm no **GitHub Actions** e ficam no
**UploadThing** (plano grátis).

## O que é automático

| | |
|---|---|
| Quando | Todos os dias às 02:30 UTC (03:30 em Luanda), workflow `.github/workflows/backups.yml`. Também à mão: Actions → *Cópias de segurança* → *Run workflow*. |
| O quê | Uma cópia (`pg_dump`) da BD de cada colégio. |
| Protecção | Cifrada com AES-256-GCM **antes** de sair; sha256 registado. O plano grátis do UploadThing só tem ficheiros públicos: o ficheiro tem uma chave aleatória que nunca é publicada e, sem a chave das cópias, não se lê. |
| Retenção | 30 dias. A cópia mais recente de cada colégio e a última reposta com sucesso **nunca** se apagam, mesmo que as cópias falhem durante semanas. |
| Teste de reposição | Todos os dias, a cópia mais recente de cada colégio é descarregada, conferida (sha256), decifrada e reposta numa BD **temporária do próprio runner**. Confirma o colégio, as tabelas e as migrações, e apaga-a. Nunca toca na produção. |
| Vigilância | Se uma cópia ou reposição falhar, ou se um colégio ficar mais de 26 h sem cópia, o job falha e o GitHub envia um email. O painel mostra "Última cópia" e "Reposição testada" em cada cópia. |
| Logs | O repositório é público: o comando não escreve nomes de colégios, endereços de servidores nem segredos (é testado). |

O comando é `pnpm run backup:once` (`apps/provisioner/src/backup-once.ts`). Não cria BDs, não aplica
migrações e não faz restauros: isso continua no provisioner.

## Configurar (uma vez)

1. No UploadThing, criar uma app só para as cópias (ex.: `eduflow-copias`) e copiar o token.
2. Guardar o token em `secrets-prod/provisioner/uploadthing.token` (fora do git).
3. `bash scripts/prod/github-backup-secrets.sh`: envia para os Secrets do repositório
   `PROD_PROVISIONER_DATABASE_URL`, `PROD_SERVER_CREDENTIALS_KEY`, `PROD_BACKUP_KEY` e `BACKUP_UPLOADTHING_TOKEN`.
   Os valores não aparecem no ecrã.
4. GitHub → Actions → *Cópias de segurança* → *Run workflow* e confirmar que termina a verde.
5. **Guardar uma cópia de `secrets-prod/provisioner/backup.key` fora deste computador** (gestor de senhas).
   Sem ela, nenhuma cópia se consegue abrir.

O `scripts/prod/provisioner-local.sh` passa a usar o mesmo UploadThing quando existe o token. As cópias
antigas da pasta `secrets-prod/backups` continuam a poder ser repostas a partir deste computador.

## Correr agora, a partir do painel (N3)

Painel → **Tarefas** → *Cópias de segurança*. Há duas formas, e a equipa escolhe a que quer usar:

| Forma | Como |
|---|---|
| **Botão no painel** | O platform-api pede ao GitHub uma execução do `backups.yml` no `main`. Precisa de um token. Com ele, o painel mostra também as últimas execuções do GitHub. |
| **À mão** | Funciona sempre, mesmo sem token. No GitHub: Actions → *Cópias de segurança* → *Run workflow*. Ou neste computador: `bash scripts/prod/provisioner-local.sh`. O painel mostra o estado: colégios com cópia nas últimas 26 h, falhas em 24 h, cópias em fila e a última cópia. |

Configurar o botão é opcional:

1. No GitHub, ir a Settings → Developer settings → *Fine-grained tokens*. Criar um token **só** para o repositório `EduFlow-api`, só com a permissão **Actions: Read and write** e com data de validade.
2. No Render (`eduflow-platform-api`), criar o *Secret File* `github-actions.token` com o token e a variável `GITHUB_ACTIONS_TOKEN_FILE=/etc/secrets/github-actions.token`.
3. Para voltar ao modo manual, basta apagar o ficheiro.

O token só é lido pelo platform-api. Nunca vai para a base de dados, para as respostas da API nem para os registos.

A mesma página permite correr à mão as outras tarefas automáticas, que no plano gratuito não correm enquanto os serviços dormem:
- os prazos do email corporativo e o fim das subscrições;
- os alertas de segurança;
- as tarefas diárias dos colégios;
- o retrato diário para a monitorização.

Para as tarefas dos colégios, o platform-api precisa de `SCHOOL_API_URL`. O pedido vai assinado com a chave dos bilhetes de suporte, numa audiência própria (`eduflow:school-jobs`), por isso não são precisos segredos novos.

## Recuperar

### Um colégio perdeu ou estragou dados

1. Painel → Bases de dados → o colégio → *Cópias de segurança* → **Restaurar** na cópia escolhida
   (motivo + 2FA).
2. Correr `bash scripts/prod/provisioner-local.sh` (o restauro é feito pelo provisioner).
3. O provisioner faz primeiro uma cópia do estado actual (*Antes de restaurar*), repõe a cópia escolhida
   numa só transacção e confirma que é do colégio certo. Se algo falhar, volta ao estado anterior. No fim,
   termina as sessões e aplica as migrações em falta.
4. Os dados que entraram depois da cópia perdem-se; ficam na cópia *Antes de restaurar*, se for preciso
   recuperar alguma coisa à mão.

### O servidor de BD de um colégio desapareceu

1. Criar um servidor novo e registá-lo no painel.
2. Mudar o colégio para esse servidor (provisionar de novo) e restaurar a cópia mais recente, como acima.

### Teste de recuperação feito

`tests/integration/backups.test.ts` e `tests/integration/backup-command.test.ts`, com BDs locais de teste:

- copiar e confirmar que o ficheiro não tem dados legíveis;
- repor numa BD temporária e confirmar o colégio;
- detectar uma cópia estragada (sha256 e decifração);
- recusar a cópia de outro colégio;
- **apagar dados, restaurar e voltar a vê-los**, com a cópia *Antes de restaurar* guardada;
- retenção sem apagar a última cópia boa;
- comando diário com saída 0 ou 1, sem nomes nem endereços nos logs.

## Por decidir

- **BD da plataforma** (colégios, equipa, pagamentos da EduFlow): o provisioner não a pode ler, por isso
  não entra nestas cópias. Hoje depende só do histórico do Neon. Opções: um segredo de leitura só para a
  cópia, ou ficar com o histórico do Neon (ver o tempo do plano).
- Ficheiros (UploadThing dos colégios e do RH): não são copiados; ficam no UploadThing.
