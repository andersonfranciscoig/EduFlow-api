import type { Clock } from "../../../../../../libs/kernel/src/application/ports";
import { fail, ok, type Result } from "../../../../../../libs/kernel/src/domain/Result";
import type { StaffNotify } from "../../notifications/infrastructure/notifier";
import { type GradingError, gradingError } from "../domain/model";
import type { DeadlineExamRow, DeadlineRequestRow, PrismaMarksDeadlinesRepository } from "../infrastructure/prisma-marks-deadlines";
import { gradeName } from "./GradingModels";
import type { GradebookViewer } from "./Gradebook";

type R<T> = Promise<Result<T, GradingError>>;
type Repo = PrismaMarksDeadlinesRepository;
const today = (now: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Luanda" }).format(now);
const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const dmy = (d: string) => d.split("-").reverse().join("/");
const clean = (v: string | null | undefined) => (v ?? "").replace(/\s+/g, " ").trim();
export const REQUEST_LABELS: Record<DeadlineRequestRow["status"], string> = { PENDING: "Por decidir", APPROVED: "Aprovado", REJECTED: "Recusado" };
/** o novo prazo de um pedido aprovado: de hoje até 30 dias */
const MAX_EXTENSION_DAYS = 30;

/** Uma época × turma × disciplina, com as provas e o que falta lançar. */
export interface DeadlineBook {
  seasonId: string;
  seasonName: string;
  period: number;
  dueOn: string;
  groupId: string;
  groupLabel: string;
  subjectId: string;
  subjectName: string;
  teacherId: string | null;
  teacherName: string | null;
  students: number;
  exams: { id: string; day: string; registered: boolean; marked: number }[];
  /** notas por lançar (todas as provas) */
  missing: number;
}

/** As provas de cada época × turma × disciplina, juntas (normalmente uma). */
export function booksOf(rows: DeadlineExamRow[]): DeadlineBook[] {
  const map = new Map<string, DeadlineBook>();
  for (const r of rows) {
    const key = `${r.seasonId}:${r.groupId}:${r.subjectId}`;
    let b = map.get(key);
    if (!b) {
      b = { seasonId: r.seasonId, seasonName: r.seasonName, period: r.period, dueOn: r.dueOn, groupId: r.groupId, groupLabel: `${gradeName(r.grade, r.courseName)} · ${r.groupName}`, subjectId: r.subjectId, subjectName: r.subjectName, teacherId: r.teacherId, teacherName: r.teacherName, students: r.students, exams: [], missing: 0 };
      map.set(key, b);
    }
    const marked = r.assessmentId ? Math.min(r.marked, r.students) : 0;
    b.exams.push({ id: r.examId, day: r.examDay, registered: !!r.assessmentId, marked });
    b.missing += r.students - marked;
  }
  return [...map.values()];
}

/**
 * PRAZO DE LANÇAMENTO DAS NOTAS — cada época do calendário de provas pode ter um último dia para lançar as
 * notas das suas provas. Faltando 2 dias, o professor que ainda tem notas por lançar é lembrado; depois do
 * prazo as notas dessas provas bloqueiam (caderneta) e o professor pede um novo prazo com a justificação;
 * a direção pedagógica (quem valida as classificações) aprova com um novo prazo ou recusa com o motivo.
 */
export class MarksDeadlines {
  constructor(private readonly clock: Clock) {}

  private async year(repo: Repo, yearId?: string | null) {
    const years = await repo.years();
    return (yearId ? years.find((y) => y.id === yearId) : null) ?? (await repo.currentYear(today(this.clock.now())));
  }

  private requestDto = (r: DeadlineRequestRow) => ({
    id: r.id,
    seasonId: r.seasonId,
    seasonName: r.seasonName,
    seasonDueOn: r.seasonDueOn,
    groupId: r.groupId,
    groupLabel: `${gradeName(r.grade, r.courseName)} · ${r.groupName}`,
    subjectId: r.subjectId,
    subjectName: r.subjectName,
    teacherName: r.teacherName,
    requestedBy: r.requestedByName,
    reason: r.reason,
    status: r.status,
    statusLabel: REQUEST_LABELS[r.status],
    dueOn: r.dueOn,
    decisionNote: r.decisionNote,
    decidedBy: r.decidedByName,
    decidedAt: r.decidedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  });

  /** O estado de cada época × turma × disciplina: em dia, a terminar, em atraso (com o pedido, se há). */
  private async withState(repo: Repo, books: DeadlineBook[], requests: DeadlineRequestRow[]) {
    const day = today(this.clock.now());
    return Promise.all(
      books.map(async (b) => {
        const mine = requests.filter((r) => r.seasonId === b.seasonId && r.groupId === b.groupId && r.subjectId === b.subjectId);
        const extendedUntil = mine.filter((r) => r.status === "APPROVED" && r.dueOn).map((r) => r.dueOn!).sort().pop() ?? null;
        const passed = day > b.dueOn;
        const open = !passed || (!!extendedUntil && day <= extendedUntil);
        const state = b.missing === 0 ? "DONE" : !passed ? (addDays(day, 2) >= b.dueOn ? "DUE_SOON" : "OPEN") : open ? "EXTENDED" : "LATE";
        const pending = mine.find((r) => r.status === "PENDING");
        return {
          ...b,
          state,
          stateLabel: { DONE: "Lançadas", OPEN: "Dentro do prazo", DUE_SOON: "Prazo a terminar", EXTENDED: "Com novo prazo", LATE: "Fora do prazo" }[state],
          extendedUntil,
          open,
          pendingRequest: pending ? this.requestDto(pending) : null,
          lastRequest: mine[0] ? this.requestDto(mine[0]) : null,
        };
      }),
    );
  }

  /** "Notas em falta": por época, as turmas e disciplinas com notas por lançar e os pedidos (a direção). */
  async overview(repo: Repo, viewer: GradebookViewer, yearId?: string | null): R<Record<string, unknown>> {
    if (!viewer.canView && !viewer.canValidate) return fail(gradingError("FORBIDDEN", "Sem acesso ao acompanhamento das notas."));
    const year = await this.year(repo, yearId);
    if (!year) return ok({ year: null, years: await repo.years(), canDecide: !!viewer.canValidate, seasons: [], requests: [], totals: { late: 0, dueSoon: 0, pending: 0, teachers: 0 } });
    const [rows, requests] = await Promise.all([repo.exams(year.id), repo.requests(year.id)]);
    const books = await this.withState(repo, booksOf(rows), requests);
    const seasons = [...new Map(books.map((b) => [b.seasonId, { id: b.seasonId, name: b.seasonName, period: b.period, dueOn: b.dueOn }])).values()].map((s) => {
      const list = books.filter((b) => b.seasonId === s.id);
      return { ...s, books: list.length, done: list.filter((b) => b.state === "DONE").length, missing: list.filter((b) => b.state !== "DONE") };
    });
    const late = books.filter((b) => b.state === "LATE");
    return ok({
      year,
      years: await repo.years(),
      today: today(this.clock.now()),
      canDecide: !!viewer.canValidate,
      seasons,
      requests: requests.map(this.requestDto),
      totals: {
        late: late.length,
        dueSoon: books.filter((b) => b.state === "DUE_SOON").length,
        pending: requests.filter((r) => r.status === "PENDING").length,
        /** professores com notas por lançar fora do prazo */
        teachers: new Set(late.map((b) => b.teacherId ?? b.teacherName ?? "sem professor")).size,
      },
    });
  }

  /** O professor: as suas provas com prazo (o estado de cada uma) e os seus pedidos. */
  async mine(repo: Repo, viewer: GradebookViewer): R<Record<string, unknown>> {
    const me = viewer.support ? null : await repo.employeeOfUser(viewer.userId);
    if (!me) return fail(gradingError("FORBIDDEN", "Esta conta não está ligada a um professor."));
    const year = await this.year(repo, null);
    if (!year) return ok({ year: null, books: [], requests: [] });
    const [rows, requests] = await Promise.all([repo.exams(year.id, me.id), repo.requests(year.id, me.id)]);
    return ok({ year, today: today(this.clock.now()), books: await this.withState(repo, booksOf(rows), requests), requests: requests.map(this.requestDto) });
  }

  /** O professor pede um novo prazo (só depois do prazo, com justificação; um pedido por decidir de cada vez). */
  async request(repo: Repo, notify: StaffNotify, viewer: GradebookViewer, input: { seasonId: string; groupId: string; subjectId: string; reason: string }): R<{ id: string }> {
    const me = viewer.support ? null : await repo.employeeOfUser(viewer.userId);
    if (!me) return fail(gradingError("FORBIDDEN", "Só o professor da disciplina pede um novo prazo."));
    const b = await repo.book(input.seasonId, input.groupId, input.subjectId);
    if (!b || b.status !== "PUBLISHED" || !b.exams) return fail(gradingError("NOT_FOUND", "Não há provas desta disciplina nesta época."));
    if (b.teacherId !== me.id) return fail(gradingError("FORBIDDEN", "Só o professor da disciplina na turma pede um novo prazo."));
    if (b.yearStatus === "CLOSED") return fail(gradingError("YEAR_CLOSED", "Este ano letivo está encerrado."));
    const day = today(this.clock.now());
    if (!b.dueOn || day <= b.dueOn) return fail(gradingError("INVALID_STATE", b.dueOn ? `Ainda está dentro do prazo (até ${dmy(b.dueOn)}): lance as notas na caderneta.` : "Esta época não tem prazo de lançamento."));
    const until = await repo.extension(input.seasonId, input.groupId, input.subjectId);
    if (until && day <= until) return fail(gradingError("INVALID_STATE", `Já tem um novo prazo, até ${dmy(until)}: lance as notas na caderneta.`));
    const reason = clean(input.reason);
    if (reason.length < 10 || reason.length > 600) return fail(gradingError("INVALID_INPUT", "Explique o motivo do atraso (10 a 600 caracteres)."));
    const name = await repo.userName(viewer.userId);
    const id = await repo.addRequest({ seasonId: input.seasonId, groupId: input.groupId, subjectId: input.subjectId, employeeId: me.id, byId: viewer.userId, byName: name, reason }, this.clock.now());
    if (!id) return fail(gradingError("INVALID_STATE", "Já tem um pedido por decidir para estas notas: aguarde a decisão da direção pedagógica."));
    const r = await repo.request(id);
    try {
      const userIds = await repo.deciders();
      if (userIds.length && r)
        await notify.notify({
          kind: "MARKS_LATE_REQUESTS",
          userIds,
          title: `Pedido para lançar notas fora do prazo: ${r.subjectName}`,
          body: `${me.fullName} (${gradeName(r.grade, r.courseName)} · ${r.groupName}, ${r.seasonName}; prazo ${dmy(b.dueOn)}): ${reason}`,
          link: "/pedagogico/notas-em-falta",
          dedupeKey: `marks-request:${id}`,
        });
    } catch {
      // o aviso não desfaz o pedido
    }
    return ok({ id });
  }

  /** A direção pedagógica decide: aprova com um novo prazo (hoje a 30 dias) ou recusa com o motivo. */
  async decide(repo: Repo, notify: StaffNotify, viewer: GradebookViewer, id: string, input: { approve: boolean; dueOn?: string | null; note?: string | null }): R<{ status: "APPROVED" | "REJECTED" }> {
    if (!viewer.canValidate) return fail(gradingError("FORBIDDEN", "Decidir os pedidos exige a permissão de validar as classificações."));
    const r = await repo.request(id);
    if (!r) return fail(gradingError("NOT_FOUND", "Pedido não encontrado."));
    if (r.status !== "PENDING") return fail(gradingError("INVALID_STATE", "Este pedido já foi decidido."));
    const day = today(this.clock.now());
    const note = clean(input.note) || null;
    let dueOn: string | null = null;
    if (input.approve) {
      dueOn = input.dueOn ?? null;
      if (!dueOn || !/^\d{4}-\d{2}-\d{2}$/.test(dueOn)) return fail(gradingError("INVALID_INPUT", "Indique o novo prazo."));
      if (dueOn < day || dueOn > addDays(day, MAX_EXTENSION_DAYS)) return fail(gradingError("INVALID_INPUT", `O novo prazo vai de hoje até ${MAX_EXTENSION_DAYS} dias.`));
    } else if (!note || note.length < 3) return fail(gradingError("INVALID_INPUT", "Indique o motivo da recusa (o professor vê-o)."));
    const status = input.approve ? "APPROVED" : "REJECTED";
    const name = viewer.support ? "Suporte EduFlow" : await repo.userName(viewer.userId);
    if (!(await repo.decide(id, { status, dueOn, note, byId: viewer.support ? null : viewer.userId, byName: name }, this.clock.now()))) return fail(gradingError("CHANGED", "Este pedido foi decidido entretanto. Atualize a página."));
    if (r.employeeId) {
      try {
        await notify.notify({
          kind: "MARKS_DEADLINE",
          employeeIds: [r.employeeId],
          title: input.approve ? `Novo prazo para as notas: ${r.subjectName}, até ${dmy(dueOn!)}` : `Pedido recusado: notas de ${r.subjectName}`,
          body: input.approve
            ? `${gradeName(r.grade, r.courseName)} · ${r.groupName}, ${r.seasonName}: pode lançar as notas na caderneta até ${dmy(dueOn!)}.${note ? ` ${note}` : ""}`
            : `${gradeName(r.grade, r.courseName)} · ${r.groupName}, ${r.seasonName}. Motivo: ${note}`,
          link: `/caderneta?turma=${r.groupId}&disciplina=${r.subjectId}`,
          dedupeKey: `marks-decision:${id}`,
        });
      } catch {
        // o aviso não desfaz a decisão
      }
    }
    return ok({ status });
  }

  /**
   * O lembrete: faltando 2 dias para o prazo, cada professor com notas por lançar nessa época recebe um aviso
   * (uma vez por época × turma × disciplina: a chave do aviso não se repete). Corre no ciclo automático.
   */
  async remind(repo: Repo, notify: StaffNotify): Promise<number> {
    const due = addDays(today(this.clock.now()), 2);
    const books = booksOf(await repo.examsDueOn(due)).filter((b) => b.missing > 0 && b.teacherId);
    let sent = 0;
    for (const b of books) {
      const r = await notify.notify({
        kind: "MARKS_DEADLINE",
        employeeIds: [b.teacherId!],
        title: `Faltam 2 dias: notas de ${b.subjectName} (${b.groupLabel})`,
        body: `O prazo de lançamento das notas da ${b.seasonName} termina a ${dmy(b.dueOn)} e ainda faltam ${b.missing} ${b.missing === 1 ? "nota" : "notas"}. Depois do prazo, só com pedido aprovado pela direção pedagógica.`,
        link: `/caderneta?turma=${b.groupId}&disciplina=${b.subjectId}&periodo=${b.period}`,
        dedupeKey: `marks-due:${b.seasonId}:${b.groupId}:${b.subjectId}`,
      });
      sent += r.delivered;
    }
    return sent;
  }
}
