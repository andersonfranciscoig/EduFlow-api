import assert from "node:assert/strict";
import type { captureMail } from "./mail-capture";
import type { Reply, SchoolApiHarness, TestSchool, TestUser } from "./school-api";

/**
 * L4 · passos de operação reais, pela API (como o portal os faz): preparar o ano letivo, criar a conta da
 * família e inscrever + matricular um aluno. Os testes de cada área partem daqui.
 */
type Mail = ReturnType<typeof captureMail>;
const ok = (r: Reply, what: string, status = [200, 201]) => {
  assert.ok(status.includes(r.status), `${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 600)}`);
  return r.body;
};

/** Uma imagem PNG verdadeira (o servidor confirma o tipo pelos bytes). */
export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAP0lEQVR4nO3PQQ0AIBDAsIF/z4cKHjQ1sG1mrubunT8IIIAAAggggAACCCCAAAIIIIAAAggggAACCCCAAAIIoAeq8gF/SrI3ggAAAABJRU5ErkJggg==",
  "base64",
);

/** Um IBAN angolano com os dígitos de controlo certos (mod 97; A=10, O=24). */
export function angolanIban(bban: string) {
  const check = String(98n - (BigInt(`${bban}102400`) % 97n)).padStart(2, "0");
  return `AO${check}${bban}`;
}

/** Um comprovativo PDF (pequeno, com bytes diferentes de cada vez). */
export const proofPdf = (tag: string) => new Blob([`%PDF-1.4\n%${tag}\n%%EOF\n`], { type: "application/pdf" });

/** Hoje em Luanda (AAAA-MM-DD): os testes de operação usam datas relativas a hoje (correm em qualquer dia). */
export const luandaToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Luanda" }).format(new Date());
export const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const addMonths = (month: string, n: number) => {
  const [y, m] = month.split("-").map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
};

export interface SchoolSetup {
  yearId: string;
  classId: string;
  groupId: string;
  startsOn: string;
  endsOn: string;
  /** os meses do ano letivo (AAAA-MM), do primeiro ao último */
  months: string[];
}

/**
 * O ano letivo ativo (começa 3 meses antes do mês de hoje e dura 11 meses), uma classe (7.ª), uma turma com
 * lugares, os períodos de inscrição e matrícula abertos hoje e o formulário publicado.
 */
export async function setupSchool(api: SchoolApiHarness, s: TestSchool, owner: TestUser, o: { capacity?: number } = {}): Promise<SchoolSetup> {
  const call = (m: string, u: string, body?: unknown) => api.call(m, u, { school: s, token: owner.token, body });
  const today = luandaToday();
  const first = addMonths(today.slice(0, 7), -3);
  const months = Array.from({ length: 11 }, (_, i) => addMonths(first, i));
  const startsOn = `${first}-01`;
  const endsOn = addDays(`${addMonths(months[10], 1)}-01`, -1);
  const year = ok(await call("POST", "/pedagogy/years", { startsOn, endsOn }), "criar o ano letivo");
  // três trimestres seguidos (hoje fica no 1.º: meses 1–4, 5–8, 9–11)
  const end = (m: string) => addDays(`${addMonths(m, 1)}-01`, -1);
  const terms = [
    { startsOn: startsOn, endsOn: end(months[3]) },
    { startsOn: `${months[4]}-01`, endsOn: end(months[7]) },
    { startsOn: `${months[8]}-01`, endsOn },
  ];
  ok(await call("PUT", `/pedagogy/years/${year.id}/periods`, { kind: "TRIMESTRE", items: terms }), "os trimestres");
  ok(await call("POST", `/pedagogy/years/${year.id}/activate`), "ativar o ano letivo");
  const cls = ok(await call("POST", `/pedagogy/years/${year.id}/classes`, { grade: 7 }), "criar a classe");
  const group = ok(await call("POST", `/pedagogy/classes/${cls.id}/groups`, { shift: "MANHA", capacity: o.capacity ?? 30 }), "criar a turma");
  const window = { from: addDays(today, -1), to: addDays(today, 60) };
  ok(await call("PUT", `/admissions/settings/years/${year.id}/periods`, { applications: window, enrollments: window, renewals: null }), "abrir os períodos");
  ok(await call("POST", "/admissions/settings/publish"), "publicar o formulário");
  return { yearId: year.id, classId: cls.id, groupId: group.id, startsOn, endsOn, months };
}

/** Conta da família (encarregado) ativada com o código do email; devolve a sessão. */
export async function familyAccount(api: SchoolApiHarness, s: TestSchool, mail: Mail, email: string, fullName = "João Encarregado Teste") {
  ok(await api.call("POST", "/family/auth/register", { school: s, body: { kind: "GUARDIAN", fullName, email, phone: "923000111", password: "Senha-Familia-2027!" } }), "criar a conta da família", [202]);
  const code = mail.codeFor(email);
  assert.ok(code, `código de ativação para ${email}`);
  const act = ok(await api.call("POST", "/family/auth/activate", { school: s, body: { email, code } }), "ativar a conta da família");
  return act.accessToken as string;
}

/** O valor de teste de um campo do formulário (pelo tipo e pela chave). */
function valueFor(scope: "aluno" | "encarregado", f: { key: string; type: string; options?: string[] }, n: number): unknown {
  const byKey: Record<string, unknown> = {
    fullName: scope === "aluno" ? `Ana Teste Operação ${n}` : "João Encarregado Teste",
    birthDate: scope === "aluno" ? "2014-05-10" : "1985-02-01",
    idIssuedOn: "2022-03-01",
    idExpiresOn: "2032-03-01",
    nationality: "Angolana",
    birthplace: "Luanda",
    idNumber: scope === "aluno" ? `00451234${String(n).padStart(2, "0")}LA041` : `00123456${String(n).padStart(2, "0")}LA032`,
    municipality: "Talatona",
    neighborhood: "Camama",
    address: "Rua da Operação, casa 10",
    phone: "923456789",
    email: scope === "aluno" ? `aluno${n}@familia.ao` : "encarregado@familia.ao",
    relationship: "Pai",
    profession: "Engenheiro",
  };
  if (f.key in byKey) return byKey[f.key];
  if (f.type === "SELECT") return f.options?.includes("Luanda") ? "Luanda" : f.options?.[0];
  if (f.type === "DATE") return "2020-01-01";
  if (f.type === "PHONE") return "912345678";
  if (f.type === "EMAIL") return `${f.key.toLowerCase()}@familia.ao`;
  if (f.type === "NUMBER") return 1;
  if (f.type === "BOOLEAN") return false;
  return "Valor de teste";
}

/** A família preenche e submete a inscrição (todos os campos pedidos pelo formulário publicado). */
export async function submitApplication(api: SchoolApiHarness, s: TestSchool, family: string, setup: SchoolSetup, n = 1) {
  const f = (m: string, u: string, body?: unknown) => api.call(m, u, { school: s, token: family, body });
  const app = ok(await f("POST", "/family/applications", { processType: "NOVA" }), "começar a inscrição");
  let view = ok(await f("GET", `/family/applications/${app.id}`), "abrir a inscrição");
  const save = async (step: string, data: Record<string, unknown>) => {
    const r = ok(await f("PUT", `/family/applications/${app.id}`, { step, version: view.version, advance: true, data }), `gravar o passo ${step}`);
    const errors = r.errors ?? {};
    assert.deepEqual(errors, {}, `erros no passo ${step}: ${JSON.stringify(errors)} (dados: ${JSON.stringify(data)})`);
    view = ok(await f("GET", `/family/applications/${app.id}`), "voltar a abrir");
    return r;
  };
  await save("candidatura", { academicYearId: setup.yearId, classId: setup.classId, shift: "MANHA" });
  const fill = (scope: "aluno" | "encarregado", fields: { key: string; type: string; mode: string; options?: string[]; showWhen?: unknown }[]) =>
    Object.fromEntries(fields.filter((x) => x.type !== "FILE" && x.mode !== "HIDDEN" && !x.showWhen).map((x) => [x.key, valueFor(scope, x, n)]));
  // a fotografia entrega-se à parte (o tipo confirma-se pelos bytes)
  const photo = new FormData();
  photo.set("slot", "PHOTO");
  photo.set("file", new Blob([PNG], { type: "image/png" }), "fotografia.png");
  ok(await api.call("POST", `/family/applications/${app.id}/files`, { school: s, token: family, form: photo }), "entregar a fotografia");
  view = ok(await f("GET", `/family/applications/${app.id}`), "voltar a abrir");
  await save("aluno", { student: fill("aluno", view.form.student) });
  await save("encarregado", { guardian: fill("encarregado", view.form.guardian) });
  const problems = view.steps.filter((x: { problems: number }) => x.problems > 0);
  assert.deepEqual(problems, [], `o que falta na inscrição: ${JSON.stringify(view.problems)}`);
  const sub = ok(await f("POST", `/family/applications/${app.id}/submit`, { version: view.version, acceptTerms: true, legitimacy: true }), "submeter a inscrição");
  return { applicationId: app.id as string, number: sub.number as string | undefined };
}

/** A secretaria analisa, aprova e confirma a matrícula. Devolve o aluno e a matrícula. */
export async function approveAndEnroll(api: SchoolApiHarness, s: TestSchool, staff: TestUser, applicationId: string, groupId?: string) {
  const c = (m: string, u: string, body?: unknown) => api.call(m, u, { school: s, token: staff.token, body });
  ok(await c("POST", `/admissions/applications/${applicationId}/review`, {}), "começar a análise");
  ok(await c("POST", `/admissions/applications/${applicationId}/approve`, {}), "aprovar a inscrição");
  const detail = ok(await c("GET", `/admissions/applications/${applicationId}`), "abrir a inscrição aprovada");
  if (!detail.enrollment) ok(await c("POST", `/admissions/applications/${applicationId}/enroll`, { groupId: groupId ?? null }), "confirmar a matrícula");
  const enrollment = ok(await c("GET", `/admissions/applications/${applicationId}/enrollment`), "a matrícula");
  const { rows } = await s.db.client.query("SELECT student_id FROM applications WHERE id = $1", [applicationId]);
  return { studentId: rows[0].student_id as string, enrollment };
}

/**
 * Um professor contratado pelo RH, como no portal: tipo "Docente" (papel PROFESSOR), cadastro preenchido,
 * aprovado, vínculo ativo e acesso ao portal. Devolve o funcionário e a sua conta (para abrir sessão).
 */
export async function hireTeacher(api: SchoolApiHarness, s: TestSchool, owner: TestUser, o: { name: string; email: string; idNumber: string }) {
  const c = (m: string, u: string, body?: unknown) => api.call(m, u, { school: s, token: owner.token, body });
  const types = ok(await c("GET", "/hr/settings"), "configuração do RH");
  let typeId = (types.employeeTypes ?? types.types ?? []).find?.((t: { name: string }) => t.name === "Docente")?.id as string | undefined;
  if (!typeId) {
    typeId = ok(await c("POST", "/hr/settings/employee-types", { name: "Docente", systemRole: "PROFESSOR" }), "tipo Docente").id as string;
    const pub = await c("POST", "/hr/settings/publish");
    assert.ok(pub.status === 200 || pub.status === 409, `publicar o formulário do RH: ${pub.status}`);
  }
  const e = ok(await c("POST", "/hr/employees", { fullName: o.name, email: o.email, phone: "923111222", employeeTypeId: typeId }), "criar o cadastro");
  const photo = new FormData();
  photo.set("slot", "PHOTO");
  photo.set("file", new Blob([PNG], { type: "image/png" }), "fotografia.png");
  ok(await api.call("POST", `/hr/employees/${e.id}/documents`, { school: s, token: owner.token, form: photo }), "fotografia");
  const personal: Record<string, unknown> = {
    fullName: o.name, gender: "Masculino", birthDate: "1988-04-12", nationality: "Angolana", birthplace: "Luanda", maritalStatus: "Casado(a)",
    idNumber: o.idNumber, idIssuedOn: "2021-01-10", idExpiresOn: "2031-01-10", phone: "923111222", email: o.email,
    province: "Luanda", municipality: "Talatona", neighborhood: "Camama", address: "Rua do Professor, 5",
  };
  for (const f of e.form.personal as { key: string; type: string; required: boolean; options?: string[] }[]) {
    if (f.required && personal[f.key] === undefined && f.type !== "FILE") personal[f.key] = f.type === "SELECT" ? f.options?.[0] : f.type === "DATE" ? "2020-01-01" : "Valor de teste";
  }
  let detail = ok(await c("GET", `/hr/employees/${e.id}`), "o cadastro").employee;
  for (const step of (detail.steps ?? [{ key: "personal" }]) as { key: string }[]) {
    const r = ok(await c("PUT", `/hr/employees/${e.id}/steps/${step.key}`, { revision: detail.revision, values: step.key === "personal" ? personal : {}, complete: true }), `passo ${step.key}`);
    assert.deepEqual(r.errors ?? {}, {}, `erros no passo ${step.key}`);
    detail = ok(await c("GET", `/hr/employees/${e.id}`), "o cadastro").employee;
  }
  ok(await c("POST", `/hr/employees/${e.id}/submit`, { revision: detail.revision }), "submeter");
  ok(await c("POST", `/hr/employees/${e.id}/approve`, { jobTitle: "Professor", department: "Ensino" }), "aprovar");
  ok(await c("POST", `/hr/employees/${e.id}/employment`, { status: "ACTIVE" }), "ativar o vínculo");
  ok(await c("POST", `/hr/employees/${e.id}/portal-access`), "acesso ao portal");
  const { rows } = await s.db.client.query("SELECT user_id FROM employees WHERE id = $1", [e.id]);
  return { employeeId: e.id as string, userId: rows[0].user_id as string };
}

/**
 * A disciplina no plano da classe, um professor do RH atribuído à turma e um modelo de avaliação publicado
 * e aplicado a todo o colégio. Devolve a disciplina, o professor e a sua sessão.
 */
export async function setupTeaching(api: SchoolApiHarness, s: TestSchool, owner: TestUser, setup: SchoolSetup) {
  const c = (m: string, u: string, body?: unknown) => api.call(m, u, { school: s, token: owner.token, body });
  const subjectId = ok(await c("POST", "/pedagogy/subjects", { name: "Matemática", code: "MAT" }), "disciplina").id as string;
  ok(await c("PUT", `/pedagogy/classes/${setup.classId}/curriculum`, { items: [{ subjectId, weeklyPeriods: 4 }] }), "plano curricular");
  const hired = await hireTeacher(api, s, owner, { name: "Pedro Professor Teste", email: "pedro@colegio-a.ao", idNumber: "007654321LA011" });
  ok(await c("PUT", `/pedagogy/groups/${setup.groupId}/teachers/${subjectId}`, { employeeId: hired.employeeId }), "atribuir o professor");
  const model = ok(await c("POST", "/grading/models", { name: "Secundário (teste)", preset: "secundario-50" }), "modelo");
  const detail = ok(await c("GET", `/grading/models/${model.id}`), "o modelo");
  ok(await c("POST", `/grading/models/${model.id}/publish`, { revision: (detail.draft ?? detail.model ?? detail).revision ?? detail.revision }), "publicar o modelo");
  ok(await c("PUT", `/grading/years/${setup.yearId}/rules`, { modelId: model.id, scopes: [{}] }), "aplicar o modelo");
  return { subjectId, employeeId: hired.employeeId, teacher: await api.sessionFor(s, hired.userId) };
}

/** As permissões da secretaria para as inscrições e os alunos. */
export const SECRETARIA = [
  "admissions.access",
  "admissions.applications.view",
  "admissions.applications.review",
  "admissions.enrollments.manage",
  "admissions.students.view",
  "admissions.students.edit",
];
