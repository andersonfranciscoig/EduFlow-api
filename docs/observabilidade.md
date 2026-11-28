# Observabilidade — painel da equipa EduFlow

Controlo do fluxo de cada colégio no painel da equipa: saúde e tráfego das APIs, utilizadores e
crescimento, emails e quotas, segurança e alertas. Feito em quatro fases, cada uma com o seu PR.

| Fase | Conteúdo | Estado |
| --- | --- | --- |
| **O1** | BD de telemetria registada no painel; pedidos, sucesso, erros e tempos; estado das APIs; colégios que requerem atenção; detalhe por colégio e por utilizador | este PR |
| O2 | Utilizadores e crescimento: ativos, contas que não usam, crescimento da plataforma, retratos por colégio | a seguir |
| O3 | Emails: por dia/mês/ano e por colégio, limite por plano, avisos a 80 % e 100 % ao dono, créditos, só os essenciais acima do limite | a seguir |
| O4 | Segurança e alertas: falhas de autenticação, 429, picos por IP, picos de 5xx; alertas no painel e por email | a seguir |

## O1 · BD de telemetria

As métricas ficam numa **base de dados própria**, nunca na BD da plataforma nem nas dos colégios.
Guardam-se só agregados: nenhum corpo de pedido, nenhum IP, nenhum dado pessoal além do nome e do
papel de quem usou o portal (para a tabela de utilizadores do colégio).

### Registo no painel

1. **Monitorização → Base de telemetria**: um membro com `monitoring.manage` (e 2FA recente) cola o
   URL do **dono** de uma BD vazia (ex.: no Neon, a BD `eduflow_telemetry`).
2. O platform-api valida o URL (TLS obrigatório fora de localhost), sela-o com a chave pública
   *server-credentials* e guarda-o em `telemetry_store_secret`. O URL nunca volta a ser mostrado.
3. O **provisioner** (o único que abre o URL do dono) cria dois utilizadores com senhas aleatórias,
   com nomes derivados do nome da BD (`<bd>_ingest`, `<bd>_panel`: BDs de testes, desenvolvimento e
   produção no mesmo servidor não se pisam), aplica o esquema e as permissões e publica:
   - o URL **ingest** (só `INSERT`), selado com a chave *tenant-credentials* → school-api;
   - o URL **panel** (lê tudo e insere as suas métricas), selado com a nova chave *telemetry-panel*,
     cuja privada só o platform-api tem.
4. Estado: `NONE → PENDING → PROVISIONING → READY` (ou `FAILED` com o erro). **Voltar a preparar**
   troca as senhas e atualiza o esquema.

Sem BD configurada, o painel mostra um aviso em todas as páginas (só a quem vê a monitorização) e
as APIs continuam a funcionar normalmente, sem guardar métricas.

### Isolamento

| Quem | Vê |
| --- | --- |
| platform-api (`eduflow_platform_app`) | escreve o URL do dono cifrado, mas não o lê; não lê o URL ingest |
| school-api (`eduflow_school_directory`) | só `status` e o URL ingest selado |
| provisioner | o URL do dono e escreve os URLs selados |
| `<bd>_ingest` | só `INSERT` em `request_buckets`, `user_buckets`, `heartbeats` |
| `<bd>_panel` | `SELECT` em tudo; `INSERT` nas mesmas três |
| outros | `CONNECT` revogado a `PUBLIC`; ninguém cria tabelas no esquema público |

### Esquema (v1)

- `request_buckets` — por minuto, serviço, instância, colégio, área e classe de estado (2xx/3xx/4xx/5xx):
  contagem, soma e máximo dos tempos e histograma (≤100, ≤250, ≤500, ≤1000, ≤2500, >2500 ms) → p50/p95.
- `user_buckets` — por hora e utilizador (equipa ou família): pedidos, recusados, erros, última vez.
- `heartbeats` — sinal de vida de cada instância (versão, arranque, memória).
- `request_daily` — totais por dia (dia de Luanda).

Cada API acumula em memória e escreve de minuto a minuto (`TELEMETRY_FLUSH_MS`). Se a escrita
falhar, os dados voltam para a memória (até 20 000 chaves) e seguem na próxima.

**Retenção** (provisioner, de hora a hora): minutos 30 dias → depois totais por dia, 400 dias;
utilizadores 90 dias; sinais de vida 7 dias.

### Painel

- **Tráfego e saúde** (`/painel/monitorizacao`, 24 h / 7 dias / 30 dias): pedidos, taxa de sucesso,
  disponibilidade (sem 5xx), p50/p95, erros do servidor e recusados; gráfico empilhado; estado das
  APIs (operacional = escreveu nos últimos 3 min); áreas mais usadas; colégios, com os que requerem atenção.
- **Requerem atenção**: com ≥ 50 pedidos, erros do servidor ≥ 2 %, recusados ≥ 25 % ou p95 > 2 s;
  sem uso há 7 dias; subscrição a terminar em 7 dias; suspenso.
- **Colégio** (`/painel/monitorizacao/colegios/<slug>`): totais, série, áreas e cada utilizador
  (pedidos, recusados, erros, taxa de sucesso, última vez).
- **Base de telemetria** (`/painel/monitorizacao/telemetria`): estado da preparação, servidor, BD,
  esquema, quem registou; ao vivo: latência, versão do PostgreSQL, espaço ocupado, registos, primeiro
  e último registo, espaço por tabela e quem escreve.

### APIs (platform-api, `v1/platform/monitoring`)

| Método | Caminho | Permissão |
| --- | --- | --- |
| GET | `telemetry` (`?so_estado=1` só o estado, sem ir à BD de telemetria) | `monitoring.view` |
| PUT | `telemetry` `{ url }` | `monitoring.manage` + 2FA recente |
| POST | `telemetry/retry` | `monitoring.manage` + 2FA recente |
| GET | `overview?periodo=24h\|7d\|30d` | `monitoring.view` |
| GET | `schools/:slug?periodo=` | `monitoring.view` |

Permissões novas (grupo "Monitorização"): `monitoring.view`, `monitoring.manage`. Não são dadas
automaticamente a ninguém além do ADMIN.

### Configuração

- Desenvolvimento: `scripts/setup-dev.sh` gera `secrets/telemetry-panel.{key,pub}`, junta as variáveis
  aos `.env` e cria a BD local `eduflow_telemetry` (URL do dono em `secrets/dev-telemetry.url`, para colar no painel).
- Produção: `scripts/prod/gen-secrets.sh` gera a chave; no Render,
  platform-api `TELEMETRY_PANEL_PRIVATE_KEY_FILE=/etc/secrets/telemetry-panel.key` e
  provisioner `TELEMETRY_PANEL_PUBLIC_KEY_FILE=/etc/secrets/telemetry-panel.pub`.
  Depois, criar a BD no Neon e registar o URL do dono no painel.
- Opcionais: `TELEMETRY_FLUSH_MS` (60 000) e `TELEMETRY_RECHECK_MS` (60 000).

### Fora do âmbito da aplicação

Proteção real contra DDoS tem de ficar à frente das APIs (Cloudflare/WAF ou equivalente): a O4 deteta
e alerta, mas não absorve tráfego.
