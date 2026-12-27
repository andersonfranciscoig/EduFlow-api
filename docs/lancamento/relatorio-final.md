# EduFlow · Preparação para produção — relatório final (L5)

Data: 27/12/2026 · Âmbito: lançamento em Janeiro de 2027, **sem facturação electrónica** (certificação AGT M3–M7 suspensa).

Classificação: **CONCLUÍDO** (feito e testado) · **EM PROGRESSO** (feito, falta um passo ou um teste) ·
**PENDENTE** (por fazer ou por decidir) · **BLOQUEADOR DE LANÇAMENTO** (tem de estar resolvido antes do 1.º colégio).

## Resumo

O produto está funcional de ponta a ponta: os fluxos de cada área correm em testes automáticos contra a API
verdadeira (64 → 69 testes de integração, todos a passar no CI). Não há erros de produto conhecidos.

O que impede o lançamento **não é código**: são passos de operação em produção que só a equipa pode dar
(migrações das bases de dados, cópias de segurança, email e o plano gratuito do Render). Ver "Bloqueadores".

## 1. Bloqueadores de lançamento

| # | Bloqueador | Porquê | O que fazer |
|---|---|---|---|
| B1 | **Migrações por aplicar em produção** | O `render.yaml` faz deploy automático do `main`. O código já usa a 0060 (histórico financeiro) e a 0061 (atividades, prazo das notas). As BDs dos colégios só recebem migrações quando o provisioner arranca (corre na máquina da equipa); a BD da plataforma só com `pnpm db:deploy`. Sem a 0061, abrir uma caderneta dá erro. | Correr o provisioner de produção (aplica as migrações a todas as BDs dos colégios) e `pnpm db:deploy` na plataforma. Daqui em diante: **migrar antes de integrar** o código que precisa da migração. |
| B2 | **Cópias de segurança** | O PR da L2 (API #80, painel #22) ainda não está integrado. Hoje não há cópias automáticas nem teste de reposição em produção. A BD da plataforma não está coberta (o provisioner não a lê). | Integrar #80/#22, criar a app do UploadThing para as cópias, pôr o token em `secrets-prod/provisioner/uploadthing.token` e correr `scripts/prod/github-backup-secrets.sh`. Decidir como copiar a BD da plataforma (ver D3). |
| B3 | **Entrega dos emails** | Os códigos de entrada (família e equipa), convites e avisos dependem do email. O remetente é um endereço `@gmail.com` enviado pela Brevo: Gmail e Yahoo podem pôr em spam ou recusar (o remetente não está autenticado para a Brevo). O plano gratuito da Brevo tem 300 emails/dia. Já houve um caso de código que não chegou (/familia/entrar), por investigar. | Usar um domínio próprio autenticado na Brevo (SPF, DKIM, DMARC) como remetente; confirmar os envios no painel da Brevo; testar a entrada da família e da equipa com Gmail, Outlook e Yahoo. |

## 2. Estado por requisito

### Fiscal (obrigatório)
| Requisito | Estado |
|---|---|
| Emissão fiscal bloqueada no backend (503 `FISCAL_EMISSION_UNAVAILABLE` em documentos, séries e AGT, para todos os perfis) e no frontend (aviso oficial) | CONCLUÍDO (L1, testado) |
| O bloqueio não se desliga por configuração do colégio | CONCLUÍDO |
| Comprovativo interno "COMPROVATIVO INTERNO DE PAGAMENTO — NÃO É FACTURA FISCAL", numeração PAG- própria | CONCLUÍDO |
| Certificação AGT, séries, assinaturas, QR fiscais | Fora do âmbito (suspenso; M1/M2 guardados) |

O bloqueio não dispensa os colégios das suas obrigações fiscais; o comprovativo interno não substitui os
documentos fiscais exigidos por lei.

### Segurança financeira
| Requisito | Estado |
|---|---|
| Sem anulações silenciosas: anular um pagamento validado pede motivo e 2FA recente; fica no histórico | CONCLUÍDO (L1) |
| Histórico só de acrescentar (triggers em `payments`, `payment_items`, `payment_events`, `charges`) | CONCLUÍDO (L1) |
| Numeração interna sem duplicados em concorrência, separada da fiscal | CONCLUÍDO |
| NIF do colégio corrigível pela equipa (com motivo, 2FA e histórico) | CONCLUÍDO |

### Módulos (testes de operação, L4)
| Área | Estado |
|---|---|
| Criação de colégio (registo → validação → pagamento → ativo + BD pedida) | CONCLUÍDO |
| Ano letivo, trimestres, classes, turmas, vagas e exceções | CONCLUÍDO |
| Utilizadores e permissões (só o responsável gere; suporte não) | CONCLUÍDO |
| Inscrições e matrículas (família → secretaria), ficha do aluno com histórico | CONCLUÍDO |
| Avaliação: modelo, notas, médias do motor, fecho do período, pauta e família | CONCLUÍDO |
| Assiduidade: presenças por aula, faltas na turma e na família | CONCLUÍDO |
| Automatismos da assiduidade (prazo das presenças, resumos diários, alertas) | EM PROGRESSO — implementados; dependem do serviço acordado (ver R1) |
| RH: cadastro até ao acesso ao portal; BI único | CONCLUÍDO |
| RH: campos personalizados e documentos do cadastro | EM PROGRESSO — implementados, sem teste de operação próprio |
| Comunicação: avisos com confirmação, conversas escola ↔ família | CONCLUÍDO |
| Finanças: preçário, propinas, taxas, pagamentos, isenções, dívidas, relatórios | CONCLUÍDO |
| Documentos e cartões (corrigir na origem, cartão depois do pagamento) | CONCLUÍDO (L3) |
| Atividades dos professores e prazo de lançamento das notas | CONCLUÍDO (testado; precisa da 0061 em produção, B1) |
| Histórico académico e relatórios académicos | EM PROGRESSO — existem; sem teste de operação próprio |

### Multi-tenant e segurança
| Requisito | Estado |
|---|---|
| Uma BD por colégio; token só vale no colégio que o emitiu (todas as áreas: 401 noutro colégio) | CONCLUÍDO (L3) |
| Dados, ficheiros, pagamentos, documentos, mensagens de um colégio inexistentes noutro (404) | CONCLUÍDO (L3) |
| Mesmos identificadores em dois colégios não se misturam | CONCLUÍDO (L3) |
| Perfis restritos (professor) e permissões por rota | CONCLUÍDO (L3/L4) |
| Ficheiros cifrados (AES-256-GCM) antes do UploadThing público | CONCLUÍDO |
| Segredos fora do repositório (que é público) | CONCLUÍDO — verificado: só `.env.example` e chaves de teste inválidas |
| Dependências: portal e painel sem vulnerabilidades conhecidas; API com 4 altas e 1 moderada **transitivas** (`effect`, via `uploadthing` e a configuração do Prisma; `deepmerge-ts`, via Prisma CLI) | PENDENTE — atualizar `uploadthing`/`prisma` quando houver versões corrigidas, ou `pnpm.overrides`, com a bateria de testes |
| Limite de pedidos por utilizador atrás da Vercel: depende do `CLIENT_IP_SECRET` igual no portal, no painel e nas APIs (não está declarado no `render.yaml`) | PENDENTE — confirmar no Render e na Vercel; sem ele, todos os utilizadores partilham o IP da Vercel nos limites de pedidos (ex.: entrada) |

### Cópias e recuperação
| Requisito | Estado |
|---|---|
| Cópias automáticas diárias, cifradas, com retenção que nunca apaga a última boa | EM PROGRESSO — feito e testado (L2), PR por integrar (B2) |
| Teste de reposição automático (BD temporária) e alerta de falha | EM PROGRESSO — idem |
| Reposição com cópia de segurança do estado anterior | CONCLUÍDO (provisioner) |
| Cópia da BD da plataforma | PENDENTE — decisão D3 |

## 3. Revisão da produção (mission §7)

| Tema | Situação | Risco |
|---|---|---|
| Serviços Render (plano gratuito) | platform-api e school-api, Frankfurt, deploy automático, `healthCheckPath`. Provisioner desligado (workers são pagos): corre na máquina da equipa. | Ver R1, R2 |
| Bases de dados (Neon) | Plataforma + uma BD por colégio. | Limites do plano gratuito do Neon (tamanho e n.º de projetos/BDs) por confirmar para o n.º de colégios previsto |
| Migrações | Plataforma: `pnpm db:deploy` manual. Colégios: provisioner ao arrancar (`_tenant_migrations`). As migrações recentes só acrescentam (testado). | B1 |
| Ficheiros | UploadThing (logótipos públicos; o resto cifrado). Cada colégio tem a sua app. | Baixo |
| Tarefas automáticas | No school-api, a cada minuto (prazo das presenças, resumos, avisos das provas, cobranças diárias, lembretes de propinas, avisos agendados, lembrete do prazo das notas). | R1 |
| Logs e monitorização | Logs do Render; telemetria no painel da equipa (tráfego, utilizadores, emails, segurança); `/api/health` sem verificar a BD. | Sem alerta externo de indisponibilidade |
| Tratamento de erros | Erros de domínio → códigos HTTP com mensagem em português; falhas de avisos não desfazem a operação. | Baixo |
| Credenciais | Secret Files no Render; chaves do servidor de BD e do cofre fiscal cifradas; `secrets/` e `secrets-prod/` no `.gitignore`. | Baixo |
| Desempenho e disponibilidade | Neon e Render gratuitos: arranque a frio (~30–60 s) e pausas. | R1, R2 |

**R1 · Serviços que adormecem.** No plano gratuito, o Render pára um serviço web após ~15 min sem pedidos e
dá 750 h/mês por conta. Enquanto o school-api dorme, as tarefas automáticas não correm (lembretes, prazos,
cobranças do dia). Manter os dois serviços sempre acordados (2 × 744 h) excede as 750 h.
**R2 · Provisioner manual.** Criar a BD de um colégio novo, aplicar migrações e (até à L2) fazer cópias depende
de alguém correr o provisioner localmente.

## 4. Pendências que dependem de decisões humanas

| # | Decisão |
|---|---|
| D1 | Domínio próprio para o remetente dos emails (e, mais tarde, os portais) — resolve B3 |
| D2 | Tarefas automáticas no plano gratuito: manter só o school-api acordado (um ping periódico, ~744 h/mês) e aceitar o arranque a frio do platform-api; ou passar o school-api a um plano pago quando os parceiros assinarem |
| D3 | Cópia da BD da plataforma: um passo extra no workflow das cópias (precisa da URL só de leitura nos segredos do GitHub) ou o PITR do Neon |
| D4 | Quem corre o provisioner, quando (colégio novo, deploy com migração) e com que checklist |
| D5 | Limites do Neon e da Brevo face ao n.º de colégios do arranque |

## 5. Testes executados (BD local de teste, nunca Neon)

| Bateria | Resultado |
|---|---|
| Unitários (API) | 17/17 |
| Integração (API): finanças, histórico, fiscal, isolamento (L3), operação (L4), atividades e prazos | 69/69 (último CI: PR #83) |
| Cópias e reposição (L2, no PR #80) | 11/11 no ramo da L2 |
| Portal e painel | tsc, lint e build sem erros |

## 6. Checklist final antes do 1.º colégio

- [ ] B1: provisioner de produção corrido (migrações 0060 e 0061 em todas as BDs dos colégios) e `pnpm db:deploy` na plataforma
- [ ] B2: PR da L2 integrado, token do UploadThing das cópias e segredos do GitHub definidos; 1.ª cópia e teste de reposição verdes no Actions
- [ ] B3: remetente de email autenticado; entrada da família e da equipa testada com Gmail/Outlook/Yahoo
- [ ] `CLIENT_IP_SECRET` igual na Vercel (portal, painel) e no Render (APIs)
- [ ] `TENANT_BASE_DOMAIN` e `PORTAL_URL_TEMPLATE` de produção apontam para o endereço real do portal (Vercel)
- [ ] D2 decidido (tarefas automáticas)
- [ ] Um colégio de demonstração criado do zero em produção: registo → ativo → ano letivo → inscrição → matrícula → pagamento validado → notas → presenças
- [ ] Dependências da API atualizadas (ou risco aceite por escrito)
