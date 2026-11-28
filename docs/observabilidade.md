# Observabilidade — painel da equipa EduFlow

Controlo do fluxo de cada colégio no painel da equipa: saúde e tráfego das APIs, utilizadores e
crescimento, emails e quotas, segurança e alertas. Feito em quatro fases, cada uma com o seu PR.

| Fase | Conteúdo | Estado |
| --- | --- | --- |
| **O1** | BD de telemetria registada no painel; pedidos, sucesso, erros e tempos; estado das APIs; colégios que requerem atenção; detalhe por colégio e por utilizador | feito (#70, #71) |
| **O2** | Utilizadores e crescimento: ativos, contas que não usam, crescimento da plataforma, retratos por colégio | feito (#72) |
| **O3** | Emails: por dia/mês/ano e por colégio, limite por plano, avisos a 80 % e 100 % ao dono, créditos, só os essenciais acima do limite | feito (#73) |
| **O4** | Segurança e alertas: falhas de autenticação, 429, picos por IP, picos de 5xx; alertas no painel e por email | ver abaixo |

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

## O2 · Utilizadores e crescimento

- **Retrato diário** de cada colégio (`school_snapshots`, telemetria v2), feito pelo school-api: contas da equipa e das famílias (ativas, por ativar, nunca entraram, vistas a 7/30 dias), alunos e funcionários. Só números.
- **Ativos reais** (1/7/30 dias) a partir de `user_buckets` (uso da API, não o último login).
- Painel → Monitorização → **Utilizadores e crescimento**: indicadores, ativos por dia, estado das contas, crescimento das contas, colégios por mês, alunos face ao limite do plano e notas por colégio.

## O3 · Emails, limite por plano e créditos

**Essenciais vs. os restantes.** Seguem sempre e não contam: códigos de ativação/entrada, recuperação de
senha, convites, acesso do suporte e os avisos do próprio limite. Tudo o resto (avisos, notificações,
RH, inscrições…) conta para o **limite mensal do plano** (`plans.email_quota_monthly`, null = sem limite).

**Como decide o school-api** (`EmailMeter`, que envolve o mailer de todos os módulos):
1. dentro do limite do mês (dia 1 em Luanda) → envia;
2. acima do limite → envia enquanto houver **créditos comprados** (não expiram) e gasta um;
3. sem créditos → **não envia** (a notificação no portal continua; no histórico de envios fica "Não enviado: limite atingido").
4. aos **80 %** e aos **100 %** avisa o responsável do colégio por email (uma vez por mês cada), com o link para comprar créditos.

A contagem fica na BD do colégio (`email_usage`); o limite e os créditos pagos vêm da plataforma (o
diretório lê só `plans(id, email_quota_monthly)`, `subscription_orders(school_id, plan_id, status, created_at)`
e `email_credit_orders(school_id, emails, status)`). Cada envio conta na telemetria (`email_buckets`, v3:
hora, serviço, colégio, tipo, etiqueta, resultado, créditos — nunca o destinatário); os emails do
platform-api também, sem colégio.

**Comprar créditos** (igual aos pagamentos da subscrição):
1. Faturação → **Créditos de email**: a equipa cria os pacotes (emails, preço).
2. Área do colégio (site EduFlow, `/colegio`): o responsável vê o uso do mês, escolhe um pacote, transfere ou deposita e envia o comprovativo.
3. A equipa valida no mesmo passo da Faturação (≤ 48 h): confirmar → créditos disponíveis (o school-api vê-os em ≤ 1 min); recusar com motivo → o colégio envia outro.

**Onde se vê:**
- Painel → Monitorização → **Emails**: hoje/mês/ano, por dia e por mês, por tipo, por colégio (limite, créditos, não enviados) e créditos vendidos.
- Portal → Definições → **Emails** (direção): o mês, os créditos, os não enviados, o histórico e o botão para comprar.

| Método | Caminho | Quem |
| --- | --- | --- |
| GET | platform-api `v1/platform/monitoring/emails` | `monitoring.view` |
| GET/POST/PUT/DELETE | platform-api `v1/platform/email-credits/packages[/:id]` | `billing.view` / `billing.manage` |
| GET | platform-api `v1/platform/email-credits/orders?status=` | `billing.view` |
| POST | platform-api `v1/platform/email-credits/orders/:id/confirm` · `/reject` | `billing.manage` |
| GET | platform-api `v1/platform/email-credits/orders/:id/proof` | `billing.view` |
| GET · POST · DELETE · POST | platform-api `v1/schools/me/email-credits`, `/orders`, `/orders/:id`, `/orders/:id/proof` | responsável do colégio |
| GET | school-api `v1/emails/usage` | direção |

Configuração: `EDUFLOW_SITE_URL` no school-api (link "comprar créditos" nos avisos; por omissão `http://localhost:3001`). Opcional: `EMAIL_ALLOWANCE_TTL_MS` (60 000).

## O4 · Segurança e alertas

**O que se conta** (telemetria v4, `security_buckets`, por minuto, 30 dias): por **prefixo de IP**
(/24 em IPv4, /48 em IPv6 — nunca o IP inteiro), todos os pedidos e os sinais: entradas falhadas
(401 em caminhos de autenticação), recusas (403), pedidos travados pelo limite (429) e erros do servidor.

**Avaliador** (platform-api, de minuto a minuto; `SECURITY_ALERTS_ENABLED=false` desliga):

| Alerta | Gravidade | Quando |
| --- | --- | --- |
| Pico de tráfego (possível DDoS) | crítico | ≥ 3 000 pedidos em 5 min **e** ≥ 5× a média das últimas 24 h |
| Um endereço a inundar | crítico | ≥ 1 500 pedidos de um prefixo em 5 min |
| Força bruta nas entradas | crítico | ≥ 20 entradas falhadas de um prefixo em 10 min |
| Muitas entradas falhadas de vários endereços | crítico | ≥ 100 em 10 min de ≥ 3 prefixos |
| Muitos pedidos travados (429) | aviso | ≥ 100 de um prefixo em 5 min |
| Muitas recusas (403) | aviso | ≥ 50 de um prefixo em 10 min |
| Erros do servidor | crítico | ≥ 5 % com ≥ 100 pedidos em 5 min |
| API sem sinal | crítico | sem sinal de vida há 3 min (só se o próprio platform-api estiver em dia) |

- Um alerta por assunto enquanto não estiver resolvido (`security_alerts`, índice único parcial — várias instâncias não duplicam); as avaliações seguintes só sobem as ocorrências e o último sinal.
- O **primeiro sinal** de cada alerta vai por email a quem tem a permissão nova **`security.alerts`** (o ADMIN tem-na; não é dada a mais ninguém automaticamente).
- Sem novos sinais durante 30 min, fecha-se sozinho; resolvido à mão e o sinal volta → abre um alerta novo.
- Painel → Monitorização → **Segurança**: alertas abertos (com o conselho do que fazer; "Estou a ver" e "Resolvido" com `monitoring.manage`), sinais por hora (24 h), prefixos mais ativos e o histórico. Com alertas abertos aparece um aviso no topo de todo o painel.

APIs (`v1/platform/monitoring`): `GET security`, `GET security/open` (`monitoring.view`); `POST security/alerts/:id/ack` e `/resolve` (`monitoring.manage`).

### Fora do âmbito da aplicação

Proteção real contra DDoS tem de ficar à frente das APIs (Cloudflare/WAF ou equivalente): a O4 deteta
e alerta, mas não absorve tráfego.
