# Preparação para produção — Janeiro de 2027

Lançamento do EduFlow sem facturação electrónica. A certificação AGT (módulos 3 a 7) está **suspensa**;
o que já existe (M1, M2 e `docs/agt-certification/`) fica guardado tal como está.

| Fase | Âmbito | Estado |
|---|---|---|
| L1 | Finanças: bloqueio fiscal, comprovativo interno, histórico financeiro protegido, anulações com 2FA | Concluída (API #79, portal #78, painel #21) |
| L2 | Cópias de segurança automáticas, verificação e teste de reposição ([backups.md](backups.md)) | Em PR |
| L3 | Isolamento entre colégios em todos os módulos | Por iniciar |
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
