# Fase 1 · Auditoria

Data: 2026-12-17. Base: `EduFlow-api` em `7e8b0ff` e `EduFlow-portal` em `95ce2e2`. Nenhum código foi alterado.

## Conclusão

A plataforma tem cobranças e pagamentos, mas **não tem facturação fiscal**. Não existem facturas, séries, impostos, notas de crédito, assinaturas nem ligação à AGT. O módulo fiscal tem de ser construído de raiz.

A arquitectura é uma boa base: há uma base de dados por colégio, cifra de segredos já feita e padrões de histórico inalterável noutros módulos.

## 1. Arquitectura encontrada

| Área | O que existe |
|---|---|
| Backend | Monorepo NestJS 11 / TypeScript / Prisma 6, com três serviços: `platform-api` (equipa EduFlow e subscrições), `school-api` (portal do colégio) e `provisioner` (cria as bases de dados, aplica migrações e faz cópias) |
| Camadas | Cada módulo tem `domain`, `application`, `infrastructure` e `presentation`; `scripts/check-boundaries.mjs` verifica as fronteiras entre serviços |
| Frontend | `EduFlow` (painel da equipa) e `EduFlow-portal` (equipa do colégio e famílias), em Next.js |
| Dados | PostgreSQL: uma base da plataforma e **uma base por colégio**, cada uma com o seu utilizador |
| Autenticação | JWT ES256 com pares de chaves por público, 2FA na equipa, sessões revogáveis |
| Autorização | Permissões por pessoa (`identity/domain/permissions.ts`) e guardas nos controladores |
| Infraestrutura | `render.yaml`: `platform-api` e `school-api` no Render, plano gratuito, Frankfurt; bases no Neon; frontends no Vercel |
| Integrações externas | Brevo (email), UploadThing (ficheiros cifrados). Nenhuma fiscal |

## 2. Inventário do módulo financeiro

Código em `apps/school-api/src/modules/finance`; tabelas na migração `0041_payments`.

| Elemento | Estado | Observação |
|---|---|---|
| Cobranças (`charges`) | Existe | Inscrição, matrícula, propina, documento e outras. São dívidas internas, não documentos fiscais |
| Pagamentos (`payments`) | Existe | Só transferência e depósito, validados à mão. Número interno `PAG-000001` |
| Comprovativo de pagamento | Existe | Página A4 do portal, feita na hora a partir dos dados actuais. Diz "Não substitui a fatura, quando exigida" |
| Multas por atraso | Existe | Percentagem ou valor fixo; o tratamento fiscal não está definido |
| Isenções | Existe | Perdoar uma cobrança, com motivo. Nada tem a ver com isenção de IVA |
| Despesas | Existe | Registo interno de documentos de fornecedores |
| Factura, factura-recibo, recibo fiscal | **Não existe** | |
| Aviso de cobrança, nota de crédito, nota de débito | **Não existe** | |
| Séries | **Não existe** | |
| Impostos, códigos de isenção, retenção | **Não existe** | |
| SAF-T (AO) | **Não existe** | |
| Subscrições e facturas de parceiros (`platform-api`) | Existe | Pedidos comerciais da EduFlow aos colégios. Usam a palavra "fatura", mas não são documentos fiscais |

## 3. Não conformidades

Gravidade: **A** impede a submissão · **M** tem de ser resolvido antes de produção · **B** melhoria.

### Facturação

| N.º | Grav. | Constatação |
|---|---|---|
| NC-01 | A | Não há documentos fiscais, linhas, impostos, totais nem séries |
| NC-02 | A | Os números vêm de sequências do PostgreSQL (`payment_number_seq`). Uma transacção anulada deixa um buraco na numeração; para documentos fiscais é preciso um contador bloqueado na mesma transacção |
| NC-03 | A | Um pagamento validado pode ser anulado e as cobranças voltam a "por pagar" (`Payments.reject`). Depois de haver factura, isso exige um documento de correcção |
| NC-04 | A | O valor e a descrição de uma cobrança por pagar mudam quando muda o preçário (`PrismaPaymentsRepository.sync`). O documento fiscal tem de guardar uma cópia fixa |
| NC-05 | M | Os valores são inteiros em kwanzas, sem casas decimais, unidade, quantidade nem preço unitário |
| NC-06 | M | Só se registam transferências e depósitos. O que é recebido em numerário ou TPA na secretaria não fica no sistema e não seria facturado |

### Emitente e cliente

| N.º | Grav. | Constatação |
|---|---|---|
| NC-07 | A | O NIF e a morada do colégio só existem na base da plataforma (`schools`). O `school-api` não tem permissão para os ler (`infra/db/grants.sql`) e não há contexto fiscal |
| NC-08 | A | O NIF do colégio é verificado só pelo formato e não há forma de o corrigir depois do registo |
| NC-09 | A | O pagamento guarda apenas o nome de quem paga. O NIF do encarregado existe no formulário, mas vem escondido por omissão |
| NC-10 | M | Não existem estabelecimentos |

### Chaves e assinaturas

| N.º | Grav. | Constatação |
|---|---|---|
| NC-11 | A | Não há assinatura RS256/JWS, chave do produtor, chaves dos contribuintes nem número de validação do software |
| NC-12 | M | O produto chama-se EduFlow e o produtor EKANDA CODE. A versão é `0.2.0`, sem versões marcadas no Git; o registo na AGT pede um nome e uma versão estáveis |

### Rastreabilidade e segurança

| N.º | Grav. | Constatação |
|---|---|---|
| NC-13 | A | O histórico das finanças (`school_activity`) pode ser alterado e apagado na base de dados. Os módulos de documentos e notas já têm tabelas só de acrescentar, com triggers: o padrão reutiliza-se |
| NC-14 | M | `payment_items` apaga-se em cascata com o pagamento, e os pedidos de subscrição com o colégio |
| NC-15 | M | Não há permissões fiscais. As sessões de suporte EduFlow têm `finance.settings.manage`: não podem ter acesso às credenciais fiscais |

### Operação

| N.º | Grav. | Constatação |
|---|---|---|
| NC-16 | A | **Não há testes automatizados no repositório nem CI.** Os testes feitos até agora são scripts locais, fora do Git |
| NC-17 | A | O `provisioner` está desligado no Render: em produção não há cópias automáticas. A retenção é de 30 dias, e os documentos fiscais têm de ser conservados durante anos |
| NC-18 | M | Plano gratuito do Render: o serviço adormece, o que atrasa a consulta de estados e os reenvios. É preciso um processo sempre ligado |
| NC-19 | M | As migrações dos colégios só se aplicam quando o `provisioner` corre no computador da equipa |

## 4. Isolamento entre instituições

| Controlo | Resultado |
|---|---|
| Base de dados e utilizador PostgreSQL por colégio | Conforme |
| Colégio identificado pelo subdomínio ou por `X-Tenant`; se não coincidirem, o pedido é recusado | Conforme |
| O token só vale no colégio que o emitiu (`SchoolAuthGuard`) | Conforme, segundo o código lido; falta um teste automatizado |
| O `school-api` não lê a lista de colégios nem as subscrições completas | Conforme |
| Isolamento das chaves fiscais | Por construir |

## 5. O que se reutiliza

| Necessidade | Já existe |
|---|---|
| Guardar a chave privada e as credenciais de cada colégio | `sealSecret` / `openSealed` (`libs/kernel/.../keys.ts`): AES-256-GCM com a chave cifrada por RSA-OAEP |
| Histórico inalterável | Triggers das migrações `0048_documents` e `0049_document_issue` |
| Numeração sem concorrência | Bloqueios de linha e `pg_advisory_xact_lock`, já usados nas matrículas e no diário |
| Tarefas automáticas | `attendance-scheduler.ts`, com bloqueio por tarefa |
| PDF e QR code | `pdf-lib` e `qrcode`, já instalados |
| Assinatura RS256 | `node:crypto`, sem dependências novas |

## 6. Arquitectura proposta (para aprovar na Fase 3)

1. Módulo novo `fiscal` no `school-api`, com as mesmas quatro camadas. As finanças não falam com a AGT: pedem um documento ao módulo fiscal.
2. Documentos, linhas, séries, submissões, tentativas e auditoria ficam na **base de cada colégio**.
3. Emissão e envio separados: o documento é gravado e numerado numa transacção; o envio é feito depois, por uma fila na base de dados. Uma falha de rede deixa o documento "por enviar", nunca "aceite".
4. Antes de reenviar, consulta-se o estado do pedido anterior.
5. A chave do produtor fica num Secret File; a de cada contribuinte fica selada e só o `school-api` a abre.
6. Interruptor por colégio, desligado por omissão, e ambiente (homologação ou produção) explícito em cada documento.

## 7. Limites desta auditoria

- As páginas do Portal do Parceiro exigem um navegador com JavaScript e verificação anti-robô, e não foram lidas na íntegra. Os factos técnicos vêm do texto dessas páginas indexado por um motor de pesquisa.
- Os diplomas legais foram lidos através de resumos, não do Diário da República.
- O Guia Rápido do Utilizador não foi recebido.
- A configuração real do Render não foi consultada, só o `render.yaml`.
