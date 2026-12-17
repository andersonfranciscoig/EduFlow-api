# Resultados dos testes

Corrida de 2026-12-17, 21h33 (Luanda), no ramo `agt/m2-contexto-fiscal`, com PostgreSQL 16 local. Só dados inventados; as bases criam-se e apagam-se em cada corrida.

| Conjunto | Resultado | Duração |
|---|---|---|
| Unitários | 17 de 17 | 3 s |
| Integração, no `school-api` verdadeiro | 22 de 22 | 47 s |
| Tipos e fronteiras entre serviços | Sem erros | |

Para repetir: `pnpm test` e `pnpm typecheck`.

## O que fica demonstrado

| Tema | Evidência (`tests/integration`) |
|---|---|
| Isolamento entre colégios | O token de um colégio é recusado noutro, também nas rotas fiscais; um identificador de um colégio não existe no outro; o `school-api` não lê dados reservados da plataforma |
| NIF do emitente | Vem da plataforma; enviado no pedido é recusado; corrigido, obriga a confirmar de novo |
| Permissões | Cada área pede a sua; professores e utilizadores sem permissão são recusados |
| Credenciais | 2FA recente, seladas, só abrem no seu colégio, ausentes das respostas, dos logs e do histórico |
| Históricos | A migração não muda nenhuma tabela, regra, trigger ou linha que já existisse; o histórico fiscal não se altera nem se apaga |
| Operações financeiras | Validar, anular com motivo e conservar o histórico, pagamentos em simultâneo, transacção repetida, total desactualizado |

## Ecrãs (módulo 6)

Percorridos num navegador, com o `school-api` e o `platform-api` de teste e dados inventados:

- **Portal:** gravar o emitente, juntar a sede, confirmar, NIF de quem paga (inválido e válido), código da 2FA, guardar e retirar uma chave e ver o histórico; também em ecrã de telemóvel. Sem erros na consola.
- **Painel:** corrigir o NIF (inválido e válido) e ver o histórico.
- `tsc`, lint e build de produção dos dois, em cópias.

## O que ainda não está coberto

- A CI ainda não correu: arranca com o primeiro PR.
- Cálculo fiscal, séries, assinaturas e serviços da AGT: ainda não existem. **Não houve nenhum contacto com a AGT.**
