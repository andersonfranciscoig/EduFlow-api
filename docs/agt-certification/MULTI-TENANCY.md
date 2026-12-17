# Contexto fiscal e isolamento entre instituições

Módulo `apps/school-api/src/modules/fiscal`, migração `0059_fiscal_context`. Prepara os dados; **não emite documentos, não calcula impostos, não numera e não contacta a AGT**.

## O que existe

| Tabela (na base de cada colégio) | Conteúdo |
|---|---|
| `fiscal_entity` | Emitente: NIF, nome fiscal, nome comercial e morada. Uma só linha, com confirmação |
| `fiscal_establishments` | Estabelecimentos; há sempre um e só um principal, e não se apagam |
| `fiscal_payers` | NIF, nome, país e morada fiscal de quem paga, por conta da família |
| `fiscal_credentials` | Chave de assinatura e acesso aos serviços, selados |
| `fiscal_audit_log` | Histórico só de acrescentar |

## Regras de isolamento

1. **Uma base por colégio.** Cada pedido usa a ligação do colégio identificado pelo subdomínio ou por `X-Tenant`, e o token só vale no colégio que o emitiu.
2. **O NIF do emitente vem da plataforma** (`schools.nif`). Um pedido que traga um campo `nif` é recusado.
3. **Mudar o NIF é da equipa EduFlow** (`POST v1/platform/schools/:id/nif`, com motivo e 2FA recente). O colégio passa a `NIF_CHANGED` e tem de rever e confirmar os dados.
4. **A confirmação vale para o que a pessoa viu.** Qualquer alteração ao emitente volta a pedir confirmação.
5. **Cada credencial está presa ao seu colégio.** O envelope cifrado leva o colégio, o ambiente, o tipo e o identificador; copiado para outro colégio, não abre.

## APIs (`v1/finance/fiscal`)

| Método | Rota | Permissão |
|---|---|---|
| GET | `/` | `finance.fiscal.view` |
| PUT | `/entity` | `finance.fiscal.manage` |
| POST | `/entity/confirm` | `finance.fiscal.manage` |
| POST, PUT | `/establishments`, `/establishments/:id` | `finance.fiscal.manage` |
| GET | `/audit` | `finance.fiscal.manage` |
| GET, PUT | `/payers`, `/payers/:id` | `finance.fiscal.payers` |
| GET, POST | `/credentials`, `/credentials/signing-key`, `/credentials/api-login`, `/credentials/:id/retire` | `finance.fiscal.credentials` |

Antes de guardar ou retirar uma credencial, o portal pede o código da 2FA sem sair da sessão (`POST v1/auth/mfa/step-up`, válido 10 minutos; os erros contam para o bloqueio da conta).

**Ecrãs:** no portal, Finanças → Dados fiscais (Emitente, Estabelecimentos, Quem paga, Credenciais e Histórico, cada passo só para quem tem a permissão). No painel da equipa, “Corrigir” junto ao NIF na ficha do colégio.

O responsável do colégio tem todas as permissões, como nas outras áreas. Os outros só têm as que ele lhes der. Professores e sessões de suporte EduFlow não entram.

## Deixado de fora de propósito

Regime e códigos de IVA, código de actividade, tipos de documento, séries, numeração e o momento de emissão da propina. Dependem da documentação da AGT e do contabilista; ver [MODULE-DEPENDENCIES.md](MODULE-DEPENDENCIES.md).
