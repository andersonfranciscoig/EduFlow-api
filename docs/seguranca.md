# Auditoria de segurança — 30/12/2026

Âmbito: EduFlow-api (platform-api, school-api, provisioner, kernel), portal dos colégios (EduFlow-portal) e painel da equipa (EduFlow). A auditoria leu código e configuração e correu ferramentas automáticas; não houve testes contra a produção.

## Corrigido nesta revisão

| # | Gravidade | Problema | Correção |
|---|---|---|---|
| S1 | Alta | **Dependências vulneráveis.** 4 altas e 1 moderada, todas transitivas: `effect` (via `uploadthing` e `@prisma/config`), `@effect/platform` (via `uploadthing`) e `deepmerge-ts` (via `@prisma/config`). O `uploadthing` 7.7.4 já é a versão mais recente e continua a fixar a versão vulnerável. | `pnpm.overrides` força `effect` ^3.22.1, `@effect/platform` ^0.97.1 e `deepmerge-ts` ^8.0.0. Resultado: `pnpm audit --prod` sem vulnerabilidades. O SDK do UploadThing foi testado: carrega e assina URLs. |
| S2 | Média | **Comprovativos de pagamento da plataforma** (subscrição e créditos de email): só se verificava o tipo que o browser declara. Um ficheiro disfarçado (HTML ou executável com nome `.pdf`) chegava à equipa. | `checkProof` lê os primeiros bytes: aceita só PDF, JPG, PNG ou WEBP verdadeiros. Guarda o ficheiro com o tipo real e um nome seguro, sem caminhos nem caracteres especiais. |
| S3 | Média | **Painel da equipa sem cabeçalhos de segurança:** podia ser embutido noutro site (clickjacking) e anunciava a tecnologia usada (`X-Powered-By`). | Acrescentados `X-Frame-Options: DENY`, CSP `frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, COOP e HSTS (em produção). O `X-Powered-By` foi desligado e os argumentos das server actions deixam de ir para os registos de desenvolvimento. |
| S4 | Média | **Comprovativos abertos no painel:** o ficheiro era servido com o tipo vindo da API, sem isolamento. | `isolatedFile`: só PDF e imagens se mostram (o resto descarrega), com `nosniff`, CSP `sandbox` e sem cache. É o mesmo isolamento que o portal já usava. |
| S5 | Baixa | **APIs sem cabeçalhos de segurança.** | O middleware `securityHeaders` põe em todas as respostas: `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, CSP `default-src 'none'; frame-ancestors 'none'; sandbox`, COOP, `Permissions-Policy` e HSTS (em produção). |
| S6 | Baixa | **Portal:** faltavam CSP e HSTS. | Acrescentados os mesmos cabeçalhos CSP, COOP e HSTS do painel. |

## Verificado e em ordem
- **Autenticação.**
  - JWT com ES256 fixo, emissor e audiência próprios por tipo de token: equipa, colégio, família, suporte e tarefas.
  - A sessão é confirmada na base de dados a cada pedido.
  - 2FA obrigatória para a equipa, com 2FA recente para ações sensíveis.
- **Senhas e entradas.**
  - Senhas com bcrypt (custo 12).
  - Bloqueio de 15 min após 5 senhas erradas (equipa e colégio).
  - Códigos por email: 15 min de validade, 5 tentativas por código e limite de códigos por dia.
  - Limites de pedidos em todas as entradas e códigos.
- **Isolamento entre colégios.** O token só vale para o colégio que o emitiu, e cada colégio tem a sua base de dados e o seu utilizador PostgreSQL. Está coberto pelos testes de isolamento por módulo (L3).
- **Rotas.** Todas exigem autenticação, salvo as públicas por natureza: entrada, registo, códigos, planos, formulário de inscrição e cadastro de RH. Essas têm limites de pedidos.
- **SQL.** Consultas parametrizadas. Onde há SQL montado (`Prisma.raw`, `$queryRawUnsafe`), só entram constantes do código, nunca dados do utilizador.
- **Carregamentos no school-api.** O tipo é verificado pelos bytes, há limites de tamanho e o nome é limpo. O portal serve os ficheiros com CSP `sandbox` e `nosniff`.
- **Emails.** Os dados do utilizador são escapados nos modelos HTML.
- **Redirecionamentos.** Só caminhos internos (`lib/redirect`), por isso não há redirecionamentos abertos.
- **Cookies.** `httpOnly`, `secure` em produção e `SameSite`. Os tokens nunca chegam ao JavaScript do browser.
- **Segredos.** Nenhum segredo real versionado nos três repositórios; os alertas do varrimento eram exemplos ou endereços locais. Os erros e registos não incluem senhas nem tokens.
- **Produção.** `NODE_ENV=production` no `render.yaml`, o que deixa a documentação Swagger desligada. CORS do platform-api só para o painel; o school-api não aceita chamadas diretas de browsers.

## Riscos residuais (decisão vossa)
1. **Enumeração de contas.** O passo "identificar a conta" da entrada (equipa e colégio) diz se o email existe. Está limitado a 30 pedidos por minuto por IP. Fechar este ponto obriga a mudar a entrada em passos para "email + senha" num só passo.
2. **Família:** a senha não bloqueia a conta após erros; há limite por IP e um código por email obrigatório como segundo fator.
3. **`CLIENT_IP_SECRET`** tem de estar igual na Vercel e no Render. Sem ele, todos os utilizadores partilham o IP da Vercel nos limites de pedidos: um atacante bloqueia todos, ou os limites deixam de travar ataques distribuídos.
4. **Limites de pedidos em memória** (por instância). Com uma só instância chega; com várias, passa a ser preciso um armazenamento partilhado.
5. **CSP completa (scripts)** no portal e no painel exige nonces no proxy do Next. Fica para uma fase própria, porque pode partir páginas.

## Como repetir a verificação
- `pnpm audit --prod` nos três repositórios.
- `pnpm test`: inclui `tests/unit/security-hardening.test.ts` e o caso do comprovativo disfarçado em `ops-institution.test.ts`.
