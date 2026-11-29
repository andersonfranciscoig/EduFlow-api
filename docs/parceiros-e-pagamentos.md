# Parceiros e área de pagamentos

Colégios **parceiros** têm um contrato próprio: pagam só os **serviços de infraestrutura** que usam
(base de dados, armazenamento de ficheiros, email, servidor das aplicações), com um **preço mensal em
USD por serviço**, cobrado em **Kz ao câmbio do dia** em que a fatura é emitida. O parceiro tem o portal
todo. A equipa vê tudo o que entra e o que falta pagar na **área de pagamentos**.

## Câmbio e serviços (Painel → Parceiros)

- **Câmbio USD → Kz**: definido pela equipa (histórico guardado). Cada fatura guarda a taxa usada; mudar
  o câmbio não altera faturas já emitidas. Sem câmbio não se emitem faturas de parceiros.
- **Serviços**: Base de dados, Armazenamento de ficheiros, Email e Servidor das aplicações (criados pela
  migração); a equipa acrescenta outros ou desativa (só sai dos contratos novos).

## Contrato

- **Tornar parceiro** um colégio que já existe, ou **convidar** um colégio novo (ver abaixo).
- Periodicidade (mensal, trimestral, semestral, anual), início, fim (opcional) e, por serviço, o preço
  mensal em USD (vazio = não incluído; 0 = incluído sem custo). Um contrato ativo por colégio.
- Alterar serviços, preços ou periodicidade vale para as faturas seguintes.

## Fatura do contrato

"Emitir fatura" = serviços × meses da periodicidade, convertidos em Kz ao câmbio atual. É um pedido de
renovação da subscrição (`subscription_orders` com `partner_contract_id` e `partner_details`: linhas em
USD, taxa, total em USD), por isso o pagamento é o mesmo da subscrição: transferência ou depósito com
comprovativo, validação da equipa (≤ 48 h) e o período estende-se a partir do fim atual (pagar antes do
prazo funciona). O colégio não pode desistir de uma fatura emitida pela equipa.

Na área do colégio (`/colegio`) a fatura mostra cada serviço (USD/mês × meses, USD e Kz), a taxa usada e
o aviso de que o câmbio varia; o parceiro vê o resumo do contrato em vez de "Renovar com plano".

## Convite (colégio novo)

1. A equipa convida por email (o contrato proposto: serviços, preços, periodicidade). Um convite pendente
   por email; pode anular.
2. O link (`/colegio/convite/<token>`, 7 dias, uso único) mostra o contrato e pede os dados do colégio e
   do responsável. O email é o do convite (o link prova-o; sem código).
3. O colégio nasce **já validado**, com a 1.ª fatura do contrato por pagar. Pago e confirmado, fica ativo
   e o portal é preparado.

## Fim do contrato

| Quando | O que acontece |
| --- | --- |
| A equipa **encerra** (com motivo) | o colégio passa a cliente normal: o portal continua até ao fim do período pago; na renovação escolhe um plano. Avisado por email. |
| O contrato **chega à data de fim** | ao entrar, o responsável escolhe: **pedir a renovação** (a equipa revê serviços/preços e aprova; a fatura sai logo) ou **passar a cliente normal** (termina o contrato; escolhe um plano). Enquanto está no fim, não se emitem faturas. |

## Área de pagamentos (Painel → Pagamentos)

Das três origens — subscrições (adesão e renovação), faturas de parceiros e créditos de email:

- recebido este mês (por origem) e por mês nos últimos 12 meses;
- **em análise** (comprovativos por validar, com o prazo de 48 h e os que estão em atraso);
- **por pagar** (há quantos dias; comprovativos recusados);
- **fora do prazo** (subscrição terminada sem renovação paga, ativos ou já desativados);
- **a terminar** nos próximos 30 dias (com ou sem renovação a caminho; parceiros: emitir a fatura);
- últimos pagos e o número de parceiros ativos.

## APIs

| Método | Caminho | Quem |
| --- | --- | --- |
| GET | `v1/platform/partners` (contratos, convites, serviços, câmbio, candidatos) | `billing.view` |
| PUT | `v1/platform/partners/exchange-rate` | `billing.manage` |
| POST/PUT | `v1/platform/partners/services[/:id]` | `billing.manage` |
| POST/PUT | `v1/platform/partners/contracts[/:id]` | `billing.manage` |
| POST | `v1/platform/partners/contracts/:id/invoice` · `/end` · `/approve-renewal` | `billing.manage` |
| POST/DELETE | `v1/platform/partners/invites[/:id]` | `billing.manage` |
| GET | `v1/platform/payments` | `billing.view` |
| GET | `v1/schools/me/partner` · POST `/renewal` · `/leave` | responsável do colégio |
| GET | `v1/public/partner-invites/:token` · POST `/:token/accept` | público (link do convite) |

## Migrações

`20261129100000_partner_contracts` (câmbio, serviços, contratos, colunas das faturas) e
`20261129110000_partner_invites` (convites; quem terminou o contrato; pedido de renovação).
