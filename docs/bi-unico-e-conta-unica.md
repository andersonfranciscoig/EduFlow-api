# BI único e conta única

Uma pessoa pode ter mais do que um papel no colégio: pode ser funcionário e também encarregado de educação, ou funcionário e também aluno maior de idade. Este documento descreve como o sistema evita registos e contas duplicados nesses casos.

## I1 · O n.º do BI é único

O BI continua guardado nos dados de cada ficha: `students.data.idNumber`, `employees.personal.idNumber` e `guardians.data.idNumber`.

A migração `0057_unique_id_numbers` acrescenta a coluna **gerada** `id_number` às três tabelas:

- usa a mesma normalização da aplicação: sem espaços, pontos nem hífenes, e em maiúsculas;
- não muda nenhum caminho de escrita, porque a base de dados calcula a coluna sozinha.

**Índices únicos:**

| Tabela | Índice |
|---|---|
| Alunos | `students_id_number_key` |
| Funcionários | `employees_id_number_key`, sem contar os rejeitados e os desligados (uma readmissão pode usar o mesmo BI) |
| Encarregados | só um índice simples, para os encontrar pelo BI |

O mesmo BI pode existir em tabelas diferentes: é a mesma pessoa com mais do que um papel.

**Duplicados que já existiam** são fundidos pela migração, mas só quando o BI **e** a data de nascimento coincidem:

- tudo o que aponta para o registo que sai passa para o que fica: as chaves estrangeiras e a atividade;
- o registo que fica é, por esta ordem de preferência:
  - **alunos:** o matriculado, depois o mais antigo;
  - **funcionários:** o que tem conta, depois o que tem n.º, depois o mais antigo;
- cada par é fundido dentro de um savepoint: se houver uma colisão, por exemplo duas matrículas no mesmo ano, esse par fica como estava;
- com datas de nascimento diferentes não há fusão, porque é provável que o BI esteja mal escrito;
- se ficarem duplicados, o índice fica não único, a migração avisa (`RAISE NOTICE`) e a aplicação continua a verificar o BI antes de gravar.

**Onde se verifica o BI:**

- **RH, passo "Dados pessoais":**
  - um BI que já é de outro funcionário não se grava e o erro aparece no campo;
  - o RH vê quem tem esse BI; o candidato que se regista pelo convite não vê.
- **Inscrição, passo "Aluno" e ao submeter:**
  - aparece "Este n.º do BI já está registado noutro aluno do colégio", sem dizer quem é;
  - são considerados da própria conta o aluno titular e os educandos que o encarregado gere.
- **Secretaria, ficha do aluno:** o erro diz qual é o aluno que já tem o BI.

## I2 · Reconhecer a pessoa pelo BI

- **No RH:** se o BI escrito for de um **aluno maior de idade** ou de um **encarregado**, a resposta do passo traz `personMatch`. O portal mostra "Este BI já está no colégio… Usar os dados", que preenche os campos ainda vazios. Só quem tem sessão do RH vê esta sugestão.
- **No formulário de inscrição** (aluno maior a inscrever-se, ou encarregado):
  - se o BI for de um **funcionário com conta na área da equipa**, a pessoa vê "entre na área da equipa → Mudar de perfil";
  - a mensagem nunca mostra dados de outra pessoa;
  - um funcionário sem conta na área da equipa não bloqueia a inscrição, porque não há outra conta com que duplicar.
- **Com a conta única:** o rascunho da inscrição já traz os dados da ficha de funcionário: BI, naturalidade, morada, contactos e outros.

## I3 · Conta única

A migração `0058_family_accounts_linked_user` acrescenta `family_accounts.user_id`, com valor único, que aponta para a conta de funcionário da mesma pessoa. As contas que já existiam com o mesmo email ficam ligadas logo na migração.

**Como funciona com a conta de funcionário ativa:**

- Entra-se sempre pela área da equipa, com senha e 2FA.
- No menu, **Mudar de perfil** (`/perfil`) abre a área da família sem pedir outra senha (`POST v1/me/family-profile/open`).
- Na área da família, **Mudar para funcionário** volta à área da equipa.

**O que acontece na área da família:**

| Ação | Resultado |
|---|---|
| Entrar com a senha da família | `LINKED_TO_STAFF` (403). Só aparece depois de a senha estar certa: uma senha errada continua a dar "incorretos". |
| Recuperar a senha da família | Não é enviado código; chega um email a explicar que deve usar a conta de funcionário. |
| Criar uma conta de família com o email de um funcionário | A resposta é a mesma de sempre e não se cria conta; chega o mesmo email. |

**Como se ligam as contas:**

- **"Dar acesso ao portal"** a quem já tem conta de família: a conta de família fica ligada se tiver o mesmo email, ou se o BI do funcionário for o do aluno titular ou o do encarregado dessa conta.
- **Criar o perfil** em `/perfil` (Encarregado ou Aluno maior):
  - se já houver uma conta de família da mesma pessoa, liga essa;
  - se não houver, cria uma já ativa, sem senha própria;
  - o perfil de aluno exige 18 anos, calculados pela data da ficha do RH ou pela data indicada.
- **Sessões de suporte EduFlow** não criam perfis nem mudam de perfil.

**Quando a conta de funcionário deixa de estar ativa**, por exemplo se for suspensa, a conta de família volta a entrar sozinha. Se o perfil foi criado na área da equipa e nunca teve senha própria, define-se uma em "Esqueci-me da senha".

## APIs

| | | |
|---|---|---|
| GET | `v1/me/family-profile` | conta da equipa |
| POST | `v1/me/family-profile` `{ kind, birthDate? }` | conta da equipa |
| POST | `v1/me/family-profile/open` | conta da equipa → sessão da família |
| GET | `v1/family/me` → `account.staffLinked` | conta da família |
| PUT | `v1/hr/employees/:id/steps/personal` → `personMatch` | RH |

## Testes

E2E na BD local isolada (bloco `ia-block`):

- **Esquema:** colunas geradas, índices e a ligação das contas.
- **Fusão:** a fusão dos duplicados sobre dados de teste.
- **BI repetido:**
  - no RH, incluindo a readmissão de um funcionário desligado;
  - na inscrição, sem revelar de quem é o BI;
  - na ficha do aluno.
- **Sugestão no RH:** aparece para um aluno maior e para um encarregado, e não aparece para um aluno menor.
- **Ligação das contas:** pelo mesmo email e pelo mesmo BI.
- **Entrada na família:**
  - antes e depois de a conta de equipa estar ativa;
  - recuperar a senha;
  - criar conta com o email de um funcionário.
- **Perfis:**
  - mudar de perfil, com tokens separados para cada área;
  - criar perfil (o aluno exige 18 anos);
  - segundo perfil → 409.
- **Inscrição:**
  - o rascunho vem pré-preenchido;
  - com o BI de um funcionário, a pessoa é mandada mudar de perfil.
