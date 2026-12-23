# Preparação para produção — Janeiro de 2027

Lançamento do EduFlow sem facturação electrónica. A certificação AGT (módulos 3 a 7) está **suspensa**;
o que já existe (M1, M2 e `docs/agt-certification/`) fica guardado tal como está.

| Fase | Âmbito | Estado |
|---|---|---|
| L1 | Finanças: bloqueio fiscal, comprovativo interno, histórico financeiro protegido, anulações com 2FA | Concluída |
| L2 | Cópias de segurança automáticas, verificação e teste de reposição | Em PR |
| L3 | Isolamento entre colégios em todos os módulos | Em PR |
| L4 | Testes operacionais de ponta a ponta | Por iniciar |
| L5 | Revisão de produção e relatório final | Por iniciar |

## L1 · Finanças

### Bloqueio da emissão fiscal

- `libs/kernel/src/domain/fiscal-emission.ts` tem o aviso oficial (título e cinco parágrafos) e o texto do
  comprovativo interno. É a única fonte: o portal mostra o que a API envia.
- `GET /v1/finance/fiscal/emission` devolve `{ available: false, code, title, paragraphs, internalReceiptLabel }`.
- Qualquer pedido a `/v1/finance/fiscal/documents`, `/series` ou `/agt` (e subcaminhos, qualquer método)
  responde **503 `FISCAL_EMISSION_UNAVAILABLE`** com o aviso. Vale para todos os perfis, também o dono do colégio.
- O bloqueio está no código, não numa definição: nenhum administrador de colégio o desliga. Só uma nova
  versão do software, depois da certificação, o pode retirar.
- Não existem séries fiscais, assinaturas, QR codes fiscais nem comunicação com a AGT.

### Comprovativo interno

- Cabeçalho: **COMPROVATIVO INTERNO DE PAGAMENTO — NÃO É FACTURA FISCAL**; "Comprovativo interno n.º PAG-000123".
- O rodapé diz que não é factura, factura-recibo nem recibo fiscal e não substitui os documentos fiscais exigidos por lei.
- A numeração `PAG-` vem de uma sequência da base de dados (única, segura com pedidos em simultâneo) e é
  separada de qualquer numeração fiscal.
- Se a validação for anulada, o comprovativo continua a abrir para consulta, marcado **ANULADO**, com a data e o motivo.

### Histórico financeiro protegido (migração `0060_finance_integrity`)

Só acrescenta regras; não altera nem apaga linhas que existam.

| Tabela | Regra na base de dados |
|---|---|
| `payments` | Não se apaga. Valor, transacção, conta, comprovativo e itens não mudam. Estados: `SUBMITTED → VALIDATED/REJECTED/CANCELLED`; `VALIDATED → REJECTED` só com um motivo novo. |
| `payment_items` | Só de acrescentar. |
| `payment_events` (nova) | Cada mudança de estado, escrita por trigger (quem, quando, motivo). Só de acrescentar. |
| `charges` | Não se apagam. Uma cobrança paga não muda de valor, descrição nem tipo. |

Anular um pagamento validado pede o código da 2FA confirmado há menos de 10 minutos (`MFA_STEP_UP_REQUIRED`).
A anulação reabre as cobranças, conserva o pagamento e fica no histórico (`PAYMENT_REVERSED` e `payment_events`).

### Painel da equipa

Os pedidos de pagamento da própria EduFlow (subscrições e contratos de parceiros) deixam de se chamar
"faturas": passam a "pedidos de pagamento", porque não são documentos fiscais.

### Testes

`tests/integration/finance-integrity.test.ts` e `tests/integration/history-integrity.test.ts`, numa base de dados local de teste.

## L3 · Isolamento entre colégios

Cada colégio tem a sua base de dados; o colégio vem do cabeçalho `X-Tenant` (ou do subdomínio) e o token
leva o identificador do colégio (`tid`). O `SchoolAuthGuard` recusa (401) um token de outro colégio antes de
qualquer consulta.

`tests/integration/tenant-isolation-modules.test.ts` (base de dados local) confirma:

| O quê | Como |
|---|---|
| O token só vale no seu colégio | Uma rota de cada área (alunos, inscrições, RH, documentos, cartões, comunicação, finanças, fiscal, utilizadores, avisos): funciona em A, 401 em B |
| Suporte EduFlow | A sessão de suporte aberta para A é recusada em B |
| Os dados de A não existem em B | Com um token válido de B: aluno, funcionário, pedido de documento (ficha, ficheiro, pré-visualização, correção, notas), pagamento e comprovativo de A dão 404; nada muda em A |
| Mesmos identificadores nos dois colégios | B recebe os mesmos ids de ano, turma e aluno que A: a pesquisa de cartões de cada colégio só devolve o seu aluno |
| Perfis e permissões | O professor é recusado (403) em documentos, cartões, finanças e funcionários, mesmo com permissões; ver um pedido não chega para o corrigir; sem a permissão dos cartões não se pesquisa |

Os testes que já existiam (`tenant-isolation.test.ts`) continuam: token adulterado, colégio inexistente e as
permissões do utilizador do diretório na base de dados da plataforma.

### Também nesta fase

- **Área do colégio (`/colegio`, painel)**: um menu com uma secção por assunto (Início com as etapas e o
  próximo passo, Pagamento/Subscrição, Emails, Logótipo, Histórico), em vez de tudo na mesma página.
- **Cartão de estudante depois do pagamento**: `GET /v1/documents/payments/:id/requests` devolve os pedidos de
  documentos pagos com esse pagamento. No portal, quem valida o pagamento de um cartão segue para a emissão
  (`/documentos/pedidos/<id>?emitir=1`); a página do pagamento mostra os documentos pagos com atalhos.
- **Pesquisa de alunos para o cartão**: `GET /v1/documents/cards/students?q=` (nome, n.º de aluno, BI ou email
  da conta) em `/documentos/cartoes`; abre a turma com o aluno destacado (`?aluno=`).
- **Corrigir na origem** (documentos automáticos): `GET /v1/documents/requests/:id/sources` mostra cada dado
  usado pelo modelo, o valor atual e de onde vem; `PUT /v1/documents/requests/:id/answers` corrige os campos do
  pedido (motivo obrigatório, revisão, nota interna com o antes e o depois). Os dados da ficha corrigem-se na
  ficha. Depois emite-se uma nova versão com motivo; o documento nunca fica diferente do registo.
