import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { captureMail } from "../support/mail-capture";
import { addDays, approveAndEnroll, familyAccount, SECRETARIA, type SchoolSetup, setupSchool, submitApplication } from "../support/ops";
import { SchoolApiHarness, type TestSchool, type TestUser } from "../support/school-api";

/**
 * L4 · OPERAÇÃO — gestão académica no school-api verdadeiro (BD local de teste): configuração do ano
 * letivo, classes e turmas; utilizadores e permissões; inscrição pela família; análise e matrícula pela
 * secretaria; ficha do aluno, alterações com histórico e a turma.
 */
let api: SchoolApiHarness;
let A: TestSchool;
let owner: TestUser;
let secretaria: TestUser;
let setup: SchoolSetup;
let mail: ReturnType<typeof captureMail>;
let studentId: string;
let applicationId: string;

before(async () => {
  mail = captureMail();
  api = await SchoolApiHarness.start();
  [A] = api.schools;
  owner = await api.signIn(A, { owner: true });
  secretaria = await api.signIn(A, { role: "SECRETARIA", permissions: SECRETARIA });
});
after(async () => {
  mail?.restore();
  await api?.stop();
});
const as = (u: TestUser) => (m: string, url: string, body?: unknown) => api.call(m, url, { school: A, token: u.token, body });

test("configuração: ano letivo, classe e turma; só um ano em curso; regras das datas", async () => {
  setup = await setupSchool(api, A, owner);
  const o = as(owner);
  const year = await o("GET", `/pedagogy/years/${setup.yearId}`);
  assert.equal(year.status, 200);
  assert.equal(year.body.year.status, "ACTIVE");
  assert.equal(year.body.classes.length, 1);
  assert.equal(year.body.classes[0].groups[0].capacity, 30);
  // datas ao contrário e um segundo ano sobreposto são recusados
  assert.equal((await o("POST", "/pedagogy/years", { startsOn: setup.endsOn, endsOn: setup.startsOn })).status, 422);
  assert.equal((await o("POST", "/pedagogy/years", { startsOn: addDays(setup.startsOn, 30), endsOn: addDays(setup.endsOn, 60) })).status, 409);
  // a mesma classe duas vezes no ano não
  assert.equal((await o("POST", `/pedagogy/years/${setup.yearId}/classes`, { grade: 7 })).status, 409);
  // a secretaria (sem ser direção) não altera a estrutura pedagógica
  const s = await as(secretaria)("POST", `/pedagogy/years/${setup.yearId}/classes`, { grade: 8 });
  assert.equal(s.status, 403, JSON.stringify(s.body));
});

test("utilizadores: o responsável convida com papel e permissões; ninguém mais gere utilizadores", async () => {
  const o = as(owner);
  const invite = await o("POST", "/users", { fullName: "Carla Secretária", email: "carla@colegio-a.ao", role: "SECRETARIA", permissions: ["admissions.applications.view"] });
  assert.ok([200, 201].includes(invite.status), JSON.stringify(invite.body));
  const list = await o("GET", "/users");
  assert.equal(list.status, 200);
  const carla = (list.body.users ?? list.body.items ?? list.body).find?.((u: { email: string }) => u.email === "carla@colegio-a.ao");
  assert.ok(carla, `a convidada aparece: ${JSON.stringify(list.body).slice(0, 300)}`);
  assert.ok(mail.sent.some((m) => m.includes("carla@colegio-a.ao")), "o convite seguiu por email");
  // o mesmo email não se convida duas vezes
  assert.ok((await o("POST", "/users", { fullName: "Carla Outra", email: "carla@colegio-a.ao", role: "SECRETARIA", permissions: [] })).status >= 400);
  // só o responsável gere utilizadores (nem a secretaria, nem o suporte)
  assert.equal((await as(secretaria)("GET", "/users")).status, 403);
  assert.equal((await as(secretaria)("POST", "/users", { fullName: "Intrusa", email: "x@colegio-a.ao", role: "DIRETOR", permissions: [] })).status, 403);
  const support = await api.supportSession(A, "WRITE");
  assert.equal((await api.call("GET", "/users", { school: A, token: support })).status, 403);
});

test("inscrição e matrícula: a família inscreve, a secretaria aprova e matricula; o aluno fica na turma", async () => {
  const family = await familyAccount(api, A, mail, "joao@familia.ao");
  const sub = await submitApplication(api, A, family, setup);
  applicationId = sub.applicationId;
  assert.match(sub.number ?? "", /^INS-\d{4}-\d{5}$/, `n.º do processo: ${sub.number}`);
  // a família vê a inscrição submetida e ainda a pode corrigir até a secretaria começar a análise
  const mine = await api.call("GET", `/family/applications/${applicationId}`, { school: A, token: family });
  assert.equal(mine.body.status, "SUBMITTED");
  assert.equal(mine.body.editable, true);

  // a secretaria só vê com a permissão; sem a de decidir não aprova
  const viewer = await api.signIn(A, { role: "SECRETARIA", permissions: ["admissions.access", "admissions.applications.view"] });
  assert.equal((await as(viewer)("GET", "/admissions/applications")).status, 200);
  assert.equal((await as(viewer)("POST", `/admissions/applications/${applicationId}/approve`, {})).status, 403);
  const list = await as(secretaria)("GET", "/admissions/applications");
  assert.ok(JSON.stringify(list.body).includes(applicationId), "a inscrição aparece na lista da secretaria");

  const done = await approveAndEnroll(api, A, secretaria, applicationId, setup.groupId);
  studentId = done.studentId;
  // depois da análise começar, a família já não altera
  const locked = await api.call("GET", `/family/applications/${applicationId}`, { school: A, token: family });
  assert.equal(locked.body.editable, false);
  assert.equal((await api.call("PUT", `/family/applications/${applicationId}`, { school: A, token: family, body: { step: "aluno", version: locked.body.version, data: { student: { address: "Outra" } } } })).status, 409);
  assert.ok(done.enrollment.number, `n.º de matrícula: ${JSON.stringify(done.enrollment)}`);
  const st = await as(secretaria)("GET", `/admissions/students/${studentId}`);
  assert.equal(st.status, 200, JSON.stringify(st.body));
  assert.equal(st.body.status, "ENROLLED");
  // a turma tem o aluno; os lugares descem
  const group = await as(secretaria)("GET", `/admissions/students/groups/${setup.groupId}`);
  assert.equal(group.status, 200);
  assert.ok(JSON.stringify(group.body).includes(studentId), "o aluno aparece na turma");
  const year = await as(owner)("GET", `/pedagogy/years/${setup.yearId}`);
  assert.equal(year.body.classes[0].groups[0].confirmed, 1);
  // matricular duas vezes não
  assert.equal((await as(secretaria)("POST", `/admissions/applications/${applicationId}/enroll`, { groupId: setup.groupId })).status >= 400, true);
});

test("ficha do aluno: pesquisa, alteração com histórico e regras dos dados", async () => {
  const s = as(secretaria);
  const found = await s("GET", "/admissions/students?q=Ana Teste");
  assert.equal(found.status, 200);
  assert.ok(JSON.stringify(found.body).includes(studentId), "a pesquisa encontra o aluno");
  const before = (await s("GET", `/admissions/students/${studentId}`)).body;
  // o portal envia a ficha inteira (os valores atuais com o que mudou)
  const values = before.editable.values as Record<string, unknown>;
  const upd = await s("PATCH", `/admissions/students/${studentId}`, { ...values, address: "Rua Nova da Operação, casa 22" });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  const after = (await s("GET", `/admissions/students/${studentId}`)).body;
  assert.equal(after.editable.values.address, "Rua Nova da Operação, casa 22", "a alteração fica na ficha");
  assert.ok(JSON.stringify(after).includes("Rua da Operação, casa 10"), "o histórico guarda o valor anterior");
  assert.equal((await s("PATCH", `/admissions/students/${studentId}`, { ...values, birthDate: "2099-01-01" })).status, 422, "data de nascimento no futuro recusada");
  assert.equal((await s("PATCH", `/admissions/students/${studentId}`, { ...values, fullName: "" })).status, 422, "o nome é obrigatório");
  // sem a permissão de editar, só se vê
  const viewer = await api.signIn(A, { role: "SECRETARIA", permissions: ["admissions.access", "admissions.students.view"] });
  assert.equal((await as(viewer)("PATCH", `/admissions/students/${studentId}`, { address: "Outra" })).status, 403);
  // o professor não vê fichas de alunos pela secretaria
  const prof = await api.signIn(A, { role: "PROFESSOR", permissions: ["admissions.access", "admissions.students.view"] });
  assert.equal((await as(prof)("GET", `/admissions/students/${studentId}`)).status, 403);
});

test("turma cheia: sem lugares, a matrícula pede exceção com motivo e permissão", async () => {
  const o = as(owner);
  // a turma passa a ter só o lugar já ocupado
  const g = await o("PATCH", `/pedagogy/groups/${setup.groupId}`, { name: "A", shift: "MANHA", capacity: 1 });
  assert.equal(g.status, 200, JSON.stringify(g.body));
  const family = await familyAccount(api, A, mail, "maria@familia.ao", "Maria Encarregada Teste");
  const sub = await submitApplication(api, A, family, setup, 2);
  const c = as(secretaria);
  await c("POST", `/admissions/applications/${sub.applicationId}/review`, {});
  const approve = await c("POST", `/admissions/applications/${sub.applicationId}/approve`, {});
  assert.ok([200, 201, 409].includes(approve.status), JSON.stringify(approve.body));
  const enroll = await c("POST", `/admissions/applications/${sub.applicationId}/enroll`, { groupId: setup.groupId });
  assert.ok(enroll.status === 409 || enroll.status === 422, `sem vaga: ${enroll.status} ${JSON.stringify(enroll.body)}`);
  // com a permissão de exceção e o motivo, matricula
  const head = await api.signIn(A, { role: "SECRETARIA", permissions: [...SECRETARIA, "admissions.enrollments.override"] });
  const forced = await as(head)("POST", `/admissions/applications/${sub.applicationId}/enroll`, { groupId: setup.groupId, exceptionReason: "Irmão já matriculado na turma" });
  assert.ok([200, 201].includes(forced.status), JSON.stringify(forced.body));
});
