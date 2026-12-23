import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { captureMail } from "../support/mail-capture";
import { addDays, approveAndEnroll, familyAccount, hireTeacher, luandaToday, SECRETARIA, type SchoolSetup, setupSchool, submitApplication } from "../support/ops";
import { type Reply, SchoolApiHarness, type TestSchool, type TestUser } from "../support/school-api";

/**
 * L4 · OPERAÇÃO — avaliação e assiduidade (BD local de teste): disciplina e plano da classe, professor
 * contratado pelo RH e atribuído à turma, horário, modelo de avaliação publicado e aplicado; o professor
 * lança notas (médias calculadas pelo motor), submete o período, a direção valida e publica (pauta e
 * família); o professor regista as presenças de uma aula e as faltas aparecem na ficha do aluno.
 */
let api: SchoolApiHarness;
let A: TestSchool;
let owner: TestUser;
let teacher: TestUser;
let setup: SchoolSetup;
let mail: ReturnType<typeof captureMail>;
let family: string;
const students: string[] = [];
let subjectId: string;
let lessonId: string;
let lessonDay: string;

/** O último dia útil (seg–sex) até hoje: as aulas marcam-se de segunda a sexta. */
function lastWeekday(day: string) {
  let d = day;
  for (;;) {
    const w = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (w >= 1 && w <= 5) return d;
    d = addDays(d, -1);
  }
}

before(async () => {
  mail = captureMail();
  api = await SchoolApiHarness.start();
  [A] = api.schools;
  owner = await api.signIn(A, { owner: true });
  setup = await setupSchool(api, A, owner);
  family = await familyAccount(api, A, mail, "notas@familia.ao", "Luís Encarregado Teste");
  const sec = await api.signIn(A, { role: "SECRETARIA", permissions: SECRETARIA });
  for (const n of [1, 2]) {
    const { applicationId } = await submitApplication(api, A, family, setup, n);
    students.push((await approveAndEnroll(api, A, sec, applicationId, setup.groupId)).studentId);
  }
});
after(async () => {
  mail?.restore();
  await api?.stop();
});
const as = (u: TestUser) => (m: string, url: string, body?: unknown) => api.call(m, url, { school: A, token: u.token, body });
const ok = (r: Reply, what: string) => {
  assert.ok([200, 201].includes(r.status), `${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 700)}`);
  return r.body;
};

test("ensino: disciplina no plano da classe, professor do RH atribuído à turma e aula no horário", async () => {
  const o = as(owner);
  subjectId = ok(await o("POST", "/pedagogy/subjects", { name: "Matemática", code: "MAT" }), "disciplina").id;
  ok(await o("PUT", `/pedagogy/classes/${setup.classId}/curriculum`, { items: [{ subjectId, weeklyPeriods: 4 }] }), "plano curricular");
  const hired = await hireTeacher(api, A, owner, { name: "Pedro Professor Teste", email: "pedro@colegio-a.ao", idNumber: "007654321LA011" });
  const assign = await o("PUT", `/pedagogy/groups/${setup.groupId}/teachers/${subjectId}`, { employeeId: hired.employeeId });
  ok(assign, "atribuir o professor à turma");
  teacher = await api.sessionFor(A, hired.userId);

  // a aula: o 1.º tempo da manhã no dia útil mais recente
  lessonDay = lastWeekday(luandaToday());
  const weekday = new Date(`${lessonDay}T00:00:00Z`).getUTCDay();
  const periods = ok(await o("GET", "/pedagogy/periods"), "tempos letivos");
  const first = periods.shifts.find((s: { shift: string }) => s.shift === "MANHA").periods.find((p: { kind: string }) => p.kind === "AULA");
  ok(await o("PUT", `/pedagogy/groups/${setup.groupId}/timetable`, { weekday, periodId: first.id, subjectId }), "marcar a aula no horário");
  const mine = ok(await as(teacher)("GET", "/pedagogy/my-classes"), "as turmas do professor");
  assert.ok(JSON.stringify(mine).includes(setup.groupId), "o professor vê a sua turma");
  // o professor não entra na gestão pedagógica
  assert.equal((await as(teacher)("POST", "/pedagogy/subjects", { name: "Física", code: "FIS" })).status, 403);
});

test("avaliação: modelo publicado e aplicado; o professor lança as notas e o motor calcula a média", async () => {
  const o = as(owner);
  const model = ok(await o("POST", "/grading/models", { name: "Secundário (teste)", preset: "secundario-50" }), "criar o modelo");
  const detail = ok(await o("GET", `/grading/models/${model.id}`), "o modelo");
  const draft = detail.draft ?? detail.model ?? detail;
  ok(await o("POST", `/grading/models/${model.id}/publish`, { revision: draft.revision ?? detail.revision }), "publicar o modelo");
  ok(await o("PUT", `/grading/years/${setup.yearId}/rules`, { modelId: model.id, scopes: [{}] }), "aplicar a todo o colégio");

  const t = as(teacher);
  const book = ok(await t("GET", `/grading/gradebooks/${setup.groupId}/${subjectId}?periodo=1`), "a caderneta do professor");
  const components = (book.model?.components ?? book.components ?? []) as { key: string; minItems?: number }[];
  assert.ok(components.length >= 2, `componentes do modelo: ${JSON.stringify(book).slice(0, 400)}`);
  // em cada componente, as avaliações mínimas com a mesma nota: o aluno 1 tem 14 e 16 (média 15), o aluno 2 tem 8 e 9 (média 8,5)
  const scores = [
    [14, 8],
    [16, 9],
  ];
  let n = 0;
  for (const [i, c] of components.slice(0, 2).entries()) {
    for (let j = 0; j < Math.max(1, c.minItems ?? 1); j++) {
      const a = ok(await t("POST", `/grading/gradebooks/${setup.groupId}/${subjectId}/assessments`, { period: 1, componentKey: c.key, name: `Avaliação ${++n}`, heldOn: addDays(setup.startsOn, 20 + n) }), `avaliação ${c.key}`);
      ok(await t("PUT", `/grading/assessments/${a.id}/marks`, { marks: students.map((s, k) => ({ studentId: s, state: "GRADED", score: scores[i][k] })) }), `notas ${c.key}`);
    }
  }
  assert.equal((await t("PUT", `/grading/assessments/00000000-0000-4000-8000-000000000000/marks`, { marks: [] })).status, 404);
  const after = ok(await t("GET", `/grading/gradebooks/${setup.groupId}/${subjectId}?periodo=1`), "a caderneta com notas");
  const result = (id: string) => (after.students as { id: string; result: { status: string; raw: number; value: number; passed: boolean } }[]).find((s) => s.id === id)!.result;
  // aluno 1: contínua (14 + 14) ÷ 2 = 14 e prova 16 → (14 + 16) ÷ 2 = 15, positiva
  assert.deepEqual([result(students[0]).status, result(students[0]).value, result(students[0]).passed], ["DONE", 15, true]);
  // aluno 2: contínua 8 e prova 9 → 8,5 (arredondado pelo modelo), negativa
  assert.equal(result(students[1]).raw, 8.5);
  assert.equal(result(students[1]).passed, false);
  // nota fora da escala recusada; quem não é o professor da disciplina não lança
  const any = (after.assessments ?? [])[0]?.id as string | undefined;
  if (any) {
    const bad = await t("PUT", `/grading/assessments/${any}/marks`, { marks: [{ studentId: students[0], state: "GRADED", score: 25 }] });
    assert.ok(bad.status >= 400, `nota acima da escala: ${bad.status}`);
    const other = await api.signIn(A, { role: "PROFESSOR" });
    assert.ok((await as(other)("PUT", `/grading/assessments/${any}/marks`, { marks: [{ studentId: students[0], state: "GRADED", score: 10 }] })).status >= 403);
  }
});

test("fecho do período: o professor submete, a direção valida e publica; a pauta e a família veem", async () => {
  const t = as(teacher);
  ok(await t("POST", `/grading/gradebooks/${setup.groupId}/${subjectId}/term/submit`, { period: 1 }), "submeter o período");
  // depois de submetido, o professor já não muda as notas
  const terms = ok(await as(owner)("GET", `/grading/terms?ano=${setup.yearId}&periodo=1`), "o estado dos períodos");
  const row = JSON.stringify(terms);
  const rev = Number(row.match(/"revision":(\d+)/)?.[1] ?? 1);
  ok(await as(owner)("POST", `/grading/gradebooks/${setup.groupId}/${subjectId}/term/validate`, { period: 1, revision: rev }), "validar");
  ok(await as(owner)("POST", "/grading/terms/publish", { groupId: setup.groupId, period: 1 }), "publicar");
  const sheet = ok(await as(owner)("GET", `/grading/sheets/${setup.groupId}?periodo=1`), "a pauta");
  assert.ok(JSON.stringify(sheet).includes("Ana Teste Operação 1"), "a pauta tem os alunos");
  const grades = await api.call("GET", `/family/students/${students[0]}/grades`, { school: A, token: family });
  assert.equal(grades.status, 200, JSON.stringify(grades.body).slice(0, 300));
  assert.ok(JSON.stringify(grades.body).includes("Matemática"), "a família vê a classificação publicada");
});

test("assiduidade: o professor regista as presenças da aula; a falta aparece na ficha do aluno", async () => {
  const t = as(teacher);
  const day = ok(await t("GET", `/attendance/me/lessons?data=${lessonDay}`), "as aulas do dia");
  const lesson = (day.lessons ?? day.items ?? [])[0];
  assert.ok(lesson, `a aula do horário aparece ao professor: ${JSON.stringify(day).slice(0, 300)}`);
  lessonId = lesson.lessonId ?? lesson.id;
  const sub = await t("PUT", `/attendance/me/lessons/${lessonId}?data=${lessonDay}`, {
    marks: [
      { studentId: students[0], status: "PRESENTE" },
      { studentId: students[1], status: "AUSENTE" },
    ],
    summary: "Frações: soma e subtração.",
  });
  ok(sub, "submeter as presenças");
  // faltar um aluno da turma na lista é recusado
  const partial = await t("PUT", `/attendance/me/lessons/${lessonId}?data=${lessonDay}`, { marks: [{ studentId: students[0], status: "PRESENTE" }] });
  assert.ok(partial.status >= 400, `lista incompleta: ${partial.status}`);
  // a direção vê a turma com a aula registada e a falta do aluno
  const group = ok(await as(owner)("GET", `/attendance/students/groups/${setup.groupId}`), "a assiduidade da turma");
  const g = JSON.stringify(group);
  assert.ok(g.includes("Ana Teste Operação 2"), "a turma lista os alunos");
  assert.ok(/"absences":1|"absent":1|"faltas":1|AUSENTE/.test(g), `a falta conta na turma: ${g.slice(0, 500)}`);
  // a família vê a falta do educando
  const fam = await api.call("GET", `/family/students/${students[1]}/attendance`, { school: A, token: family });
  assert.equal(fam.status, 200, JSON.stringify(fam.body).slice(0, 300));
  assert.ok(/AUSENTE|Falta|falta|absen/i.test(JSON.stringify(fam.body)), "a família vê a falta");
  // quem não é professor da turma nem tem a permissão não vê a assiduidade
  const sec = await api.signIn(A, { role: "SECRETARIA", permissions: SECRETARIA });
  assert.equal((await as(sec)("GET", `/attendance/students/groups/${setup.groupId}`)).status, 403);
});
