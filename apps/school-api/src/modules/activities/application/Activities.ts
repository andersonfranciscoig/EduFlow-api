import { createHash, randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import type { Prisma, PrismaClient } from ".prisma/tenant-client";
import type { Clock } from "../../../../../../libs/kernel/src/application/ports";
import { fail, ok, type Result } from "../../../../../../libs/kernel/src/domain/Result";
import { checkUpload } from "../../documents/domain/issuing";
import { notifyFamily } from "../../family/infrastructure/family-notify";
import type { Gradebook, GradebookViewer } from "../../grading/application/Gradebook";
import { gradeName } from "../../grading/application/GradingModels";
import type { PrismaGradebookRepository } from "../../grading/infrastructure/prisma-gradebook";
import type { PrismaGradingSettingsRepository } from "../../grading/infrastructure/prisma-grading-settings";
import type { HrFileStore } from "../../hr/application/employee-ports";
import { ACTIVITY_KINDS, type ActivitiesError, activitiesError, checkActivity, periodFor } from "../domain/activities";
import type { ActivityRow, PrismaActivitiesRepository } from "../infrastructure/prisma-activities";

type R<T> = Promise<Result<T, ActivitiesError>>;
type Repo = PrismaActivitiesRepository;
type Upload = { originalname: string; mimetype: string; buffer: Buffer } | undefined;
const today = (now: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Luanda" }).format(now);
const dmy = (d: string) => d.split("-").reverse().join("/");

export interface Grading {
  gradebook: Gradebook;
  books: PrismaGradebookRepository;
  settings: PrismaGradingSettingsRepository;
}
export interface ActivityViewer {
  userId: string;
  support: boolean;
  /** grading.access: a gestão vê as atividades de todas as turmas */
  canView: boolean;
}

/**
 * ATIVIDADES DOS PROFESSORES — o professor da disciplina na turma lança tarefas, atividades de férias e
 * trabalhos (com data de entrega e enunciado opcional, cifrado no armazenamento do colégio). A família (o
 * encarregado de um menor ou o aluno maior) é avisada e descarrega o enunciado. Se conta para a avaliação
 * contínua, cria-se a avaliação na caderneta, no período da entrega: as notas lançam-se lá.
 */
export class Activities {
  private readonly logger = new Logger("Activities");
  constructor(private readonly clock: Clock) {}

  dto = (a: ActivityRow) => ({
    id: a.id,
    kind: a.kind,
    kindLabel: ACTIVITY_KINDS[a.kind].label,
    title: a.title,
    instructions: a.instructions,
    dueOn: a.dueOn,
    group: { id: a.groupId, label: `${gradeName(a.grade, a.courseName)} · ${a.groupName}` },
    subject: { id: a.subjectId, name: a.subjectName, color: a.subjectColor },
    teacher: a.teacherName,
    file: a.fileKey ? { name: a.fileName, mimeType: a.fileMime, size: a.fileSize } : null,
    /** conta para a avaliação contínua (a avaliação na caderneta e o período) */
    assessment: a.assessmentId ? { id: a.assessmentId, period: a.assessmentPeriod } : null,
    status: a.status,
    statusLabel: a.status === "CANCELLED" ? "Cancelada" : a.dueOn < today(this.clock.now()) ? "Entrega passou" : "Por entregar",
    cancelReason: a.cancelReason,
    createdBy: a.createdByName,
    createdAt: a.createdAt.toISOString(),
  });

  /** O professor: as turmas e disciplinas que dá (anos abertos) e as suas atividades. */
  async mine(repo: Repo, viewer: ActivityViewer) {
    const me = viewer.support ? null : await repo.employeeOfUser(viewer.userId);
    if (!me) return fail(activitiesError("FORBIDDEN", "As atividades são dos professores: esta conta não está ligada a um professor."));
    const [teaching, list] = await Promise.all([repo.teaching(me.id), repo.list({ employeeId: me.id, includeCancelled: true })]);
    return ok({
      kinds: Object.entries(ACTIVITY_KINDS).map(([value, k]) => ({ value, ...k })),
      today: today(this.clock.now()),
      teaching: teaching.map((t) => ({ yearId: t.yearId, yearName: t.yearName, groupId: t.groupId, groupLabel: `${gradeName(t.grade, t.courseName)} · ${t.groupName}`, grade: t.grade, subjectId: t.subjectId, subjectName: t.subjectName, subjectColor: t.subjectColor, students: t.students })),
      activities: list.map(this.dto),
    });
  }

  /**
   * Lançar uma atividade. Com `countsForGrade`, cria a avaliação na caderneta (componente contínua do modelo,
   * no período da entrega) antes de gravar: se a caderneta não a aceitar, nada fica gravado.
   */
  async create(
    repo: Repo,
    store: HrFileStore,
    grading: Grading,
    db: PrismaClient,
    viewer: ActivityViewer,
    input: { groupId: string; subjectId: string; kind: unknown; title: unknown; instructions?: unknown; dueOn: unknown; countsForGrade?: boolean; componentKey?: string | null },
    file: Upload,
  ): R<{ id: string; assessmentId: string | null; notified: number }> {
    const me = viewer.support ? null : await repo.employeeOfUser(viewer.userId);
    if (!me) return fail(activitiesError("FORBIDDEN", "Só os professores lançam atividades."));
    const t = (await repo.teaching(me.id)).find((x) => x.groupId === input.groupId && x.subjectId === input.subjectId);
    if (!t) return fail(activitiesError("FORBIDDEN", "Só o professor da disciplina na turma lança atividades para ela."));
    const day = today(this.clock.now());
    const checked = checkActivity(input, { today: day, yearEndsOn: t.yearEndsOn });
    if (!checked.ok) return fail(activitiesError("INVALID_INPUT", checked.message));
    const a = checked.value;

    // o enunciado (opcional): PDF, JPG ou PNG até 10 MB, tipo confirmado pelos bytes
    let upload: { name: string; mime: string; content: Buffer } | null = null;
    if (file && file.buffer?.length) {
      const c = checkUpload(file);
      if (!c.ok) return fail(activitiesError("INVALID_INPUT", c.message));
      if (!store.ready) return fail(activitiesError("NOT_AVAILABLE", "O armazenamento de ficheiros deste colégio ainda não está configurado: lance a atividade sem ficheiro ou fale com a direção."));
      upload = { name: c.name, mime: c.mime, content: file.buffer };
    }

    // o período (se conta para a nota) confirma-se antes de guardar o ficheiro
    const period = input.countsForGrade ? periodFor(await repo.periods(t.yearId), a.dueOn) : null;
    if (input.countsForGrade && !period) return fail(activitiesError("INVALID_STATE", "O ano letivo não tem um período para essa data de entrega (Pedagógico → Ano letivo)."));
    const id = randomUUID();
    const stored = upload ? { ...(await store.save(`activities/${id}`, { fileName: upload.name, mimeType: upload.mime, content: upload.content })), name: upload.name, mime: upload.mime, size: upload.content.length, sha256: createHash("sha256").update(upload.content).digest("hex") } : null;

    // conta para a avaliação contínua: a avaliação na caderneta, no período da entrega
    let assessmentId: string | null = null;
    if (input.countsForGrade && period) {
      const gv: GradebookViewer = { userId: viewer.userId, support: false, canView: viewer.canView };
      let componentKey = input.componentKey ?? null;
      if (!componentKey) {
        const view = await grading.gradebook.view(grading.books, grading.settings, gv, input.groupId, input.subjectId, period);
        const comps = (view.ok ? ((view.value.model as { components?: { key: string; source: string }[] } | null)?.components ?? []) : []).filter((c) => c.source === "CONTINUOUS");
        if (!comps.length) return fail(activitiesError("INVALID_STATE", "O modelo de avaliação desta disciplina não tem avaliação contínua neste período: lance a atividade sem contar para a nota."));
        componentKey = comps[0].key;
      }
      const created = await grading.gradebook.createAssessment(grading.books, grading.settings, gv, input.groupId, input.subjectId, { period, componentKey, name: a.title.slice(0, 80), heldOn: a.dueOn });
      if (!created.ok) return fail(activitiesError(created.error.code === "FORBIDDEN" ? "FORBIDDEN" : "INVALID_STATE", `A caderneta não aceitou a avaliação: ${created.error.message}`));
      assessmentId = created.value.id;
    }

    const now = this.clock.now();
    await repo.insert({ id, yearId: t.yearId, groupId: t.groupId, subjectId: t.subjectId, employeeId: me.id, kind: a.kind, title: a.title, instructions: a.instructions, dueOn: a.dueOn, assessmentId, file: stored, byId: viewer.userId, byName: me.fullName }, now);

    // avisar as famílias (o encarregado de cada menor e o aluno maior com conta)
    let notified = 0;
    try {
      const kind = ACTIVITY_KINDS[a.kind].label;
      for (const r of await repo.recipients(t.groupId, day)) {
        await notifyFamily(db as PrismaClient | Prisma.TransactionClient, {
          accountId: r.accountId,
          studentId: r.studentId,
          kind: "STUDENT_ACTIVITIES",
          title: `${kind} de ${t.subjectName}: ${a.title} · ${r.firstName}`,
          body: `Entrega a ${dmy(a.dueOn)}.${upload ? " O enunciado está na plataforma, para descarregar ou imprimir." : ""}${assessmentId ? " Conta para a avaliação contínua." : ""}`,
          link: `/familia/atividades?aluno=${r.studentId}`,
          now,
        });
        notified++;
      }
    } catch (e) {
      this.logger.warn(`aviso das atividades falhou: ${(e as Error).message}`);
    }
    return ok({ id, assessmentId, notified });
  }

  /** Cancelar (com o motivo): a família é avisada. A avaliação na caderneta, se há, fica (o professor apaga-a lá). */
  async cancel(repo: Repo, db: PrismaClient, viewer: ActivityViewer, id: string, rawReason: string): R<{ cancelled: true }> {
    const me = viewer.support ? null : await repo.employeeOfUser(viewer.userId);
    const a = await repo.activity(id);
    if (!a) return fail(activitiesError("NOT_FOUND", "Atividade não encontrada."));
    if (!me || a.employeeId !== me.id) return fail(activitiesError("FORBIDDEN", "Só o professor que lançou a atividade a cancela."));
    if (a.status !== "PUBLISHED") return fail(activitiesError("INVALID_STATE", "Esta atividade já foi cancelada."));
    const reason = rawReason.replace(/\s+/g, " ").trim();
    if (reason.length < 3 || reason.length > 300) return fail(activitiesError("INVALID_INPUT", "Indique o motivo do cancelamento (3 a 300 caracteres)."));
    const now = this.clock.now();
    if (!(await repo.cancel(id, reason, now))) return fail(activitiesError("INVALID_STATE", "Esta atividade já foi cancelada."));
    try {
      for (const r of await repo.recipients(a.groupId, today(now))) {
        await notifyFamily(db, { accountId: r.accountId, studentId: r.studentId, kind: "STUDENT_ACTIVITIES", title: `Atividade cancelada: ${a.title} · ${r.firstName}`, body: `${a.subjectName}. Motivo: ${reason}`, link: `/familia/atividades?aluno=${r.studentId}`, now });
      }
    } catch (e) {
      this.logger.warn(`aviso do cancelamento falhou: ${(e as Error).message}`);
    }
    return ok({ cancelled: true as const });
  }

  /** A família: as atividades das turmas dos alunos que a conta vê (o próprio, ou os menores que gere). */
  async familyList(repo: Repo, accountId: string, studentId?: string | null) {
    const students = await repo.familyStudents(accountId, today(this.clock.now()));
    const chosen = studentId ? students.filter((s) => s.id === studentId) : students;
    if (studentId && !chosen.length) return fail(activitiesError("NOT_FOUND", "Aluno não encontrado."));
    const groups = chosen.map((s) => s.groupId).filter((g): g is string => !!g);
    const list = await repo.list({ groupIds: groups, includeCancelled: true });
    return ok({
      students: students.map((s) => ({ id: s.id, name: s.name })),
      activities: list.map((a) => ({ ...this.dto(a), studentIds: chosen.filter((s) => s.groupId === a.groupId).map((s) => s.id) })),
    });
  }

  /** O enunciado: o professor que a lançou, a gestão (grading.access) ou a família de um aluno da turma. */
  async file(repo: Repo, store: HrFileStore, who: { kind: "STAFF"; viewer: ActivityViewer } | { kind: "FAMILY"; accountId: string }, id: string): R<{ fileName: string; mimeType: string; content: Buffer }> {
    const a = await repo.activity(id);
    if (!a || !a.fileKey) return fail(activitiesError("NOT_FOUND", "Enunciado não encontrado."));
    if (who.kind === "FAMILY") {
      const students = await repo.familyStudents(who.accountId, today(this.clock.now()));
      if (!students.some((s) => s.groupId === a.groupId)) return fail(activitiesError("NOT_FOUND", "Enunciado não encontrado."));
    } else {
      const me = who.viewer.support ? null : await repo.employeeOfUser(who.viewer.userId);
      if (!who.viewer.canView && (!me || me.id !== a.employeeId)) return fail(activitiesError("NOT_FOUND", "Enunciado não encontrado."));
    }
    return ok({ fileName: a.fileName ?? "enunciado", mimeType: a.fileMime ?? "application/octet-stream", content: await store.read(a.fileKey) });
  }
}
