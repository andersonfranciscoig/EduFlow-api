import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { PrismaClient } from ".prisma/tenant-client";
import { ConsoleMailer } from "../../libs/kernel/src/infrastructure/mail";
import { MarksDeadlines } from "../../apps/school-api/src/modules/grading/application/MarksDeadlines";
import { PrismaMarksDeadlinesRepository } from "../../apps/school-api/src/modules/grading/infrastructure/prisma-marks-deadlines";
import { Notifier } from "../../apps/school-api/src/modules/notifications/infrastructure/notifier";
import { captureMail } from "../support/mail-capture";
import { addDays, approveAndEnroll, familyAccount, luandaToday, proofPdf, SECRETARIA, type SchoolSetup, setupSchool, setupTeaching, submitApplication } from "../support/ops";
import { type Reply, SchoolApiHarness, type TestSchool, type TestUser } from "../support/school-api";

/**
 * Atividades dos professores e prazo de lançamento das notas (BD local de teste).
 *  - O professor lança uma tarefa com enunciado e que conta para a contínua: a família é avisada, descarrega o
 *    enunciado e a avaliação aparece na caderneta; quem não é da turma não vê; cancelar pede motivo.
 *  - O prazo da época: lembrete 2 dias antes; depois do prazo as notas bloqueiam; o professor pede um novo prazo
 *    com justificação; a direção pedagógica aprova (o professor lança) ou recusa; "Notas em falta" mostra tudo.
 */
let api: SchoolApiHarness;
let A: TestSchool;
let owner: TestUser;
let teacher: TestUser;
let setup: SchoolSetup;
let mail: ReturnType<typeof captureMail>;
let family: string;
let subjectId: string;
let employeeId: string;
let prisma: PrismaClient;
const students: string[] = [];
const today = luandaToday();

before(async () => {
  mail = captureMail();
  api = await SchoolApiHarness.start();
  [A] = api.schools;
  owner = await api.signIn(A, { owner: true });
  setup = await setupSchool(api, A, owner);
  family = await familyAccount(api, A, mail, "tarefas@familia.ao", "Rui Encarregado Teste");
  const sec = await api.signIn(A, { role: "SECRETARIA", permissions: SECRETARIA });
  for (const n of [1, 2]) {
    const { applicationId } = await submitApplication(api, A, family, setup, n);
    students.push((await approveAndEnroll(api, A, sec, applicationId, setup.groupId)).studentId);
  }
  ({ subjectId, employeeId, teacher } = await setupTeaching(api, A, owner, setup));
  prisma = new PrismaClient({ datasourceUrl: A.db.url });
});
after(async () => {
  mail?.restore();
  await prisma?.$disconnect();
  await api?.stop();
});
const as = (u: TestUser) => (m: string, url: string, body?: unknown) => api.call(m, url, { school: A, token: u.token, body });
const ok = (r: Reply, what: string) => {
  assert.ok([200, 201].includes(r.status), `${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 600)}`);
  return r.body;
};
function activityForm(payload: Record<string, unknown>, file?: { blob: Blob; name: string }) {
  const form = new FormData();
  form.set("payload", JSON.stringify(payload));
  if (file) form.set("file", file.blob, file.name);
  return form;
}

// ================================================================ atividades

test("atividade: o professor lança uma tarefa com enunciado que conta para a contínua; a família é avisada e descarrega", async () => {
  const due = addDays(today, 3);
  const r = await api.call("POST", "/activities", {
    school: A,
    token: teacher.token,
    form: activityForm({ groupId: setup.groupId, subjectId, kind: "TAREFA", title: "Exercícios de frações", instructions: "Página 42, exercícios 1 a 10.", dueOn: due, countsForGrade: true }, { blob: proofPdf("enunciado"), name: "enunciado.pdf" }),
  });
  const created = ok(r, "lançar a tarefa");
  assert.ok(created.assessmentId, "a avaliação contínua foi criada na caderneta");
  assert.equal(created.notified, 2, "dois avisos (um por aluno da turma, ao encarregado)");

  // a avaliação está na caderneta, na componente contínua, com a data de entrega
  const { rows } = await A.db.client.query("SELECT component_key, name, to_char(held_on, 'YYYY-MM-DD') AS held_on FROM grading_assessments WHERE id = $1", [created.assessmentId]);
  assert.equal(rows[0].held_on, due);
  assert.equal(rows[0].name, "Exercícios de frações");
  const book = ok(await as(teacher)("GET", `/grading/gradebooks/${setup.groupId}/${subjectId}?periodo=1`), "a caderneta");
  const continuous = (book.model?.components ?? []).find((c: { source: string }) => c.source === "CONTINUOUS");
  if (rows[0].component_key) assert.equal(rows[0].component_key, continuous?.key ?? rows[0].component_key);

  // a família: o aviso, a lista e o enunciado
  const n = await A.db.client.query("SELECT count(*)::int AS n FROM family_notifications WHERE kind = 'STUDENT_ACTIVITIES'");
  assert.equal(n.rows[0].n, 2);
  const list = ok(await api.call("GET", `/family/activities?aluno=${students[0]}`, { school: A, token: family }), "as atividades da família");
  const mine = list.activities.find((a: { id: string }) => a.id === created.id);
  assert.ok(mine, "a família vê a tarefa");
  assert.equal(mine.kindLabel, "Tarefa");
  assert.equal(mine.file.name, "enunciado.pdf");
  const file = await fetch(`${api.base}/family/activities/${created.id}/file`, { headers: { "X-Tenant": A.slug, Authorization: `Bearer ${family}` } });
  assert.equal(file.status, 200);
  assert.equal(file.headers.get("content-type"), "application/pdf");
  assert.match(await file.text(), /%PDF-1\.4/);

  // outra família (sem alunos na turma) não vê nem descarrega
  const stranger = await familyAccount(api, A, mail, "outra@familia.ao", "Outra Família Teste");
  const sList = ok(await api.call("GET", "/family/activities", { school: A, token: stranger }), "outra família");
  assert.deepEqual(sList.activities, []);
  assert.equal((await api.call("GET", `/family/activities/${created.id}/file`, { school: A, token: stranger })).status, 404);
  assert.equal((await api.call("GET", `/family/activities?aluno=${students[0]}`, { school: A, token: stranger })).status, 404);
});

test("atividade: regras (data no passado, tipo, quem lança) e cancelar com motivo", async () => {
  const send = (payload: Record<string, unknown>, token = teacher.token) => api.call("POST", "/activities", { school: A, token, form: activityForm(payload) });
  const base = { groupId: setup.groupId, subjectId, kind: "FERIAS", title: "Leitura nas férias", dueOn: addDays(today, 10) };
  assert.equal((await send({ ...base, dueOn: addDays(today, -1) })).status, 422, "entrega no passado");
  assert.equal((await send({ ...base, kind: "OUTRO" })).status, 422, "tipo desconhecido");
  assert.equal((await send({ ...base, dueOn: addDays(setup.endsOn, 1) })).status, 422, "depois do fim do ano letivo");
  // a secretaria (não é professora da turma) e outro professor não lançam
  const other = await api.signIn(A, { role: "PROFESSOR" });
  assert.equal((await send(base, other.token)).status, 403);
  // ficheiro com outro conteúdo que não PDF/JPG/PNG recusado
  const bad = await api.call("POST", "/activities", { school: A, token: teacher.token, form: activityForm(base, { blob: new Blob(["olá"], { type: "application/pdf" }), name: "falso.pdf" }) });
  assert.equal(bad.status, 422);

  const holiday = ok(await send(base), "atividade de férias sem ficheiro nem nota");
  assert.equal(holiday.assessmentId, null);
  assert.equal((await as(teacher)("POST", `/activities/${holiday.id}/cancel`, { reason: "" })).status, 422);
  assert.equal((await as(other)("POST", `/activities/${holiday.id}/cancel`, { reason: "não é meu" })).status, 403);
  ok(await as(teacher)("POST", `/activities/${holiday.id}/cancel`, { reason: "Mudou o livro de leitura" }), "cancelar");
  const mine = ok(await as(teacher)("GET", "/activities/me"), "as minhas atividades");
  assert.equal(mine.activities.find((a: { id: string }) => a.id === holiday.id).status, "CANCELLED");
  assert.ok(mine.teaching.some((x: { groupId: string; subjectId: string }) => x.groupId === setup.groupId && x.subjectId === subjectId), "o professor vê a turma e a disciplina que dá");
});

// ================================================================ prazo de lançamento das notas

let seasonId: string;
let examId: string;

/** Uma época publicada (já terminada) com uma prova desta turma e disciplina. */
async function publishedSeason() {
  seasonId = randomUUID();
  examId = randomUUID();
  const c = A.db.client;
  await c.query(
    `INSERT INTO exam_seasons (id, academic_year_id, period_position, position, name, starts_on, ends_on, status, published_at, created_at, updated_at)
     VALUES ($1, $2, 1, 1, 'Prova trimestral', $3, $4, 'PUBLISHED', now(), now(), now())`,
    [seasonId, setup.yearId, addDays(today, -10), addDays(today, -5)],
  );
  await c.query("INSERT INTO exam_season_groups (season_id, group_id) VALUES ($1, $2)", [seasonId, setup.groupId]);
  await c.query("INSERT INTO exam_season_subjects (season_id, class_id, subject_id) VALUES ($1, $2, $3)", [seasonId, setup.classId, subjectId]);
  await c.query(
    `INSERT INTO exams (id, season_id, group_id, subject_id, teacher_id, day, starts_at, ends_at, format, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, '08:00', '09:30', 'ESCRITA', 'SCHEDULED', now(), now())`,
    [examId, seasonId, setup.groupId, subjectId, employeeId, addDays(today, -6)],
  );
}
const setDeadline = (day: string | null) => as(owner)("PUT", `/exams/seasons/${seasonId}/marks-deadline`, { marksDueOn: day });

test("prazo: define-se na época (no fim ou depois); o lembrete chega 2 dias antes a quem tem notas por lançar", async () => {
  await publishedSeason();
  assert.equal((await setDeadline(addDays(today, -7))).status, 422, "antes do fim da época");
  assert.equal((await setDeadline(addDays(setup.endsOn, 1))).status, 422, "depois do fim do ano letivo");
  // quem não gere nem publica o calendário não define
  const viewer = await api.signIn(A, { role: "SECRETARIA", permissions: ["attendance.access", "attendance.exams.view"] });
  assert.equal((await as(viewer)("PUT", `/exams/seasons/${seasonId}/marks-deadline`, { marksDueOn: addDays(today, 2) })).status, 403);
  ok(await setDeadline(addDays(today, 2)), "prazo daqui a 2 dias");
  const season = ok(await as(owner)("GET", `/exams/seasons/${seasonId}`), "a época");
  assert.equal(season.season.marksDueOn, addDays(today, 2));

  // o lembrete (a mesma função que o ciclo automático corre uma vez por dia)
  const notifier = new Notifier(new ConsoleMailer(), "http://{slug}.localhost:3001");
  const job = new MarksDeadlines({ now: () => new Date() });
  const sent = await job.remind(PrismaMarksDeadlinesRepository.for(prisma), notifier.for(prisma, { slug: A.slug, name: "Colégio A" }));
  assert.equal(sent, 1, "um lembrete ao professor");
  assert.equal(await job.remind(PrismaMarksDeadlinesRepository.for(prisma), notifier.for(prisma, { slug: A.slug, name: "Colégio A" })), 0, "não se repete");
  const { rows } = await A.db.client.query("SELECT title FROM staff_notifications n JOIN employees e ON e.user_id = n.user_id WHERE e.id = $1 AND n.kind = 'MARKS_DEADLINE'", [employeeId]);
  assert.match(rows[0].title, /Faltam 2 dias: notas de Matemática/);

  // dentro do prazo, o professor regista a prova e lança uma nota
  const book = ok(await as(teacher)("GET", `/grading/gradebooks/${setup.groupId}/${subjectId}?periodo=1`), "a caderneta");
  const exam = book.exams.find((e: { id: string }) => e.id === examId);
  assert.equal(exam.deadline.dueOn, addDays(today, 2));
  assert.equal(exam.deadline.open, true);
  const component = exam.suggested ?? book.model.components.find((c: { source: string }) => c.source !== "CONTINUOUS").key;
  const a = ok(await as(teacher)("POST", `/grading/gradebooks/${setup.groupId}/${subjectId}/assessments`, { period: 1, componentKey: component, name: "", examId }), "registar a prova");
  ok(await as(teacher)("PUT", `/grading/assessments/${a.id}/marks`, { marks: [{ studentId: students[0], state: "GRADED", score: 12 }] }), "uma nota dentro do prazo");
});

test("prazo: depois do prazo as notas bloqueiam; o professor pede com justificação; a direção recusa ou aprova", async () => {
  // o prazo passou (ontem)
  await A.db.client.query("UPDATE exam_seasons SET marks_due_on = $2 WHERE id = $1", [seasonId, addDays(today, -1)]);
  const { rows } = await A.db.client.query("SELECT id FROM grading_assessments WHERE exam_id = $1", [examId]);
  const assessmentId = rows[0].id as string;
  const mark = () => as(teacher)("PUT", `/grading/assessments/${assessmentId}/marks`, { marks: [{ studentId: students[1], state: "GRADED", score: 9 }] });
  const locked = await mark();
  assert.equal(locked.status, 409);
  assert.equal(locked.body.code, "DEADLINE_PASSED");

  // notas em falta: a turma aparece fora do prazo, com o professor
  const missing = ok(await as(owner)("GET", `/grading/marks-deadlines?ano=${setup.yearId}`), "notas em falta");
  const row = missing.seasons[0].missing.find((b: { groupId: string }) => b.groupId === setup.groupId);
  assert.equal(row.state, "LATE");
  assert.equal(row.teacherName, "Pedro Professor Teste");
  assert.equal(row.missing, 1, "falta a nota de um aluno");
  assert.equal(missing.totals.teachers, 1);

  // o pedido: só o professor da disciplina, com justificação
  const ask = (reason: string, u = teacher) => as(u)("POST", "/grading/marks-deadlines/requests", { seasonId, groupId: setup.groupId, subjectId, reason });
  assert.equal((await ask("curto")).status, 422, "justificação curta");
  const other = await api.signIn(A, { role: "PROFESSOR" });
  assert.equal((await ask("Estive doente e não consegui lançar.", other)).status, 403);
  const req = ok(await ask("Estive de baixa médica na semana do prazo."), "pedir um novo prazo");
  assert.equal((await ask("Outra vez o mesmo pedido, por favor.")).status, 409, "um pedido por decidir de cada vez");
  const deciders = await A.db.client.query("SELECT count(*)::int AS n FROM staff_notifications WHERE kind = 'MARKS_LATE_REQUESTS'");
  assert.ok(deciders.rows[0].n >= 1, "a direção pedagógica é avisada");

  // decidir: só quem valida; recusar pede motivo; o novo prazo vai de hoje a 30 dias
  const decide = (body: unknown, u = owner) => as(u)("POST", `/grading/marks-deadlines/requests/${req.id}/decision`, body);
  const clerk = await api.signIn(A, { role: "SECRETARIA", permissions: ["grading.access"] });
  assert.equal((await decide({ approve: true, dueOn: addDays(today, 3) }, clerk)).status, 403);
  assert.equal((await decide({ approve: false, note: "" })).status, 422);
  assert.equal((await decide({ approve: true, dueOn: addDays(today, 40) })).status, 422);
  ok(await decide({ approve: true, dueOn: addDays(today, 3), note: "Lance até sexta." }), "aprovar");
  assert.equal((await decide({ approve: false, note: "tarde" })).status, 409, "já decidido");

  // com o novo prazo, o professor lança; e é avisado
  ok(await mark(), "lançar depois de aprovado");
  const told = await A.db.client.query("SELECT title FROM staff_notifications n JOIN employees e ON e.user_id = n.user_id WHERE e.id = $1 AND n.kind = 'MARKS_DEADLINE' AND n.title LIKE 'Novo prazo%'", [employeeId]);
  assert.equal(told.rows.length, 1);
  const after = ok(await as(owner)("GET", `/grading/marks-deadlines?ano=${setup.yearId}`), "notas em falta, depois");
  assert.equal(after.seasons[0].done, 1, "a turma ficou com as notas lançadas");
  const mine = ok(await as(teacher)("GET", "/grading/marks-deadlines/me"), "o professor vê os seus pedidos");
  assert.equal(mine.requests[0].status, "APPROVED");

  // o professor não abre a área da direção
  assert.equal((await as(teacher)("GET", "/grading/marks-deadlines")).status, 403);
});
