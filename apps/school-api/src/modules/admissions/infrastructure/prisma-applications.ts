import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from ".prisma/tenant-client";
import type { ApplicationStatus, Entry, Shift, StepKey } from "../domain/applications";
import { formatApplicationNumber, normalizedIdNumber } from "../domain/applications";
import type { ProcessType } from "../domain/settings";
import type { ApplicationFileRow, ApplicationRow, ApplicationsRepository, DecisionRow, OpenYear, StaffFilters, SubmitInput, SubmitOutcome } from "../application/applications-ports";
import { type NotificationKind, notifyFamily } from "../../family/infrastructure/family-notify";

type AppSel = Prisma.ApplicationGetPayload<object>;

/** O que dizer à família em cada decisão da secretaria. */
const DECISION_NOTE: Partial<Record<ApplicationStatus, { kind: NotificationKind; title: (what: string, name: string) => string; body: (what: string) => string }>> = {
  CORRECTION_REQUIRED: { kind: "APPLICATION_CORRECTION", title: (w, n) => `Correções pedidas na ${w} de ${n}`, body: (w) => `Abra a ${w}, corrija o que foi pedido e reenvie.` },
  APPROVED: { kind: "APPLICATION_APPROVED", title: (w, n) => `${w === "renovação" ? "Renovação" : "Inscrição"} de ${n} aprovada`, body: () => "Falta a matrícula: a vaga está guardada." },
  REJECTED: { kind: "APPLICATION_REJECTED", title: (w, n) => `${w === "renovação" ? "Renovação" : "Inscrição"} de ${n} não aprovada`, body: () => "Contacte a secretaria do colégio para saber mais." },
};
const iso = (d: Date) => d.toISOString().slice(0, 10);
const json = (v: unknown) => (v && typeof v === "object" ? (v as Entry) : {});

const toRow = (a: AppSel): ApplicationRow => ({
  id: a.id,
  number: a.number,
  accountId: a.accountId,
  studentId: a.studentId,
  processType: a.processType as ProcessType,
  formVersion: a.formVersion,
  academicYearId: a.academicYearId,
  classId: a.classId,
  shift: a.shift as Shift | null,
  studentData: json(a.studentData),
  guardianData: json(a.guardianData),
  sectionsData: json(a.sectionsData) as unknown as Record<string, Entry[]>,
  status: a.status as ApplicationStatus,
  currentStep: a.currentStep as StepKey,
  version: a.version,
  termsAcceptedAt: a.termsAcceptedAt,
  legitimacyDeclared: a.legitimacyDeclared,
  submittedAt: a.submittedAt,
  createdAt: a.createdAt,
  updatedAt: a.updatedAt,
});

/** O que a família pode alterar e reenviar (igual a EDITABLE do serviço). */
const FAMILY_EDITABLE: ApplicationStatus[] = ["DRAFT", "SUBMITTED", "CORRECTION_REQUIRED"];

const toDecision = (r: Prisma.ApplicationHistoryGetPayload<object>): DecisionRow => ({
  id: r.id,
  fromStatus: r.fromStatus as ApplicationStatus | null,
  toStatus: r.toStatus as ApplicationStatus,
  actorKind: r.actorKind as "FAMILY" | "STAFF",
  actorName: r.actorName,
  reason: r.reason,
  notes: r.notes,
  steps: r.steps as StepKey[],
  createdAt: r.createdAt,
});

/** Estados em que a inscrição de um aluno ainda "ocupa" o ano (não se faz outra igual). */
const ACTIVE: ApplicationStatus[] = ["SUBMITTED", "UNDER_REVIEW", "CORRECTION_REQUIRED", "APPROVED"];

class Duplicate extends Error {
  constructor(readonly number: string) {
    super("duplicate");
  }
}
class Stale extends Error {}

/** Inscrições na BD do PRÓPRIO colégio. */
export class PrismaApplicationsRepository implements ApplicationsRepository {
  constructor(private readonly db: PrismaClient) {}

  async byAccount(accountId: string) {
    const rows = await this.db.application.findMany({
      where: { accountId },
      orderBy: { createdAt: "desc" },
      include: { academicYear: { select: { name: true } }, schoolClass: { select: { grade: true, course: { select: { name: true } } } } },
    });
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      processType: r.processType as ProcessType,
      status: r.status as ApplicationStatus,
      currentStep: r.currentStep as StepKey,
      studentName: typeof json(r.studentData).fullName === "string" ? (json(r.studentData).fullName as string) : null,
      yearName: r.academicYear?.name ?? null,
      grade: r.schoolClass?.grade ?? null,
      courseName: r.schoolClass?.course?.name ?? null,
      submittedAt: r.submittedAt,
      updatedAt: r.updatedAt,
    }));
  }

  async byId(id: string) {
    const a = await this.db.application.findUnique({ where: { id } });
    return a ? toRow(a) : null;
  }

  async create(row: Parameters<ApplicationsRepository["create"]>[0]) {
    await this.db.application.create({
      data: {
        id: row.id,
        accountId: row.accountId,
        studentId: row.studentId ?? null,
        processType: row.processType,
        formVersion: row.formVersion,
        academicYearId: row.academicYearId,
        classId: row.classId,
        shift: row.shift,
        studentData: row.studentData as Prisma.InputJsonValue,
        guardianData: row.guardianData as Prisma.InputJsonValue,
        sectionsData: row.sectionsData as unknown as Prisma.InputJsonValue,
        status: row.status,
        currentStep: row.currentStep,
        createdAt: row.createdAt,
        updatedAt: row.createdAt,
      },
    });
  }

  async save(id: string, expectedVersion: number, set: Parameters<ApplicationsRepository["save"]>[2], now: Date) {
    const data: Prisma.ApplicationUncheckedUpdateManyInput = { version: { increment: 1 }, updatedAt: now };
    if ("academicYearId" in set) data.academicYearId = set.academicYearId;
    if ("classId" in set) data.classId = set.classId;
    if ("shift" in set) data.shift = set.shift;
    if (set.studentData) data.studentData = set.studentData as Prisma.InputJsonValue;
    if (set.guardianData) data.guardianData = set.guardianData as Prisma.InputJsonValue;
    if (set.sectionsData) data.sectionsData = set.sectionsData as unknown as Prisma.InputJsonValue;
    if (set.currentStep) data.currentStep = set.currentStep;
    const r = await this.db.application.updateMany({ where: { id, version: expectedVersion, status: { in: FAMILY_EDITABLE } }, data });
    return r.count === 1 ? expectedVersion + 1 : null;
  }

  async remove(id: string) {
    await this.db.application.delete({ where: { id } });
  }

  async files(applicationId: string): Promise<ApplicationFileRow[]> {
    const rows = await this.db.applicationFile.findMany({ where: { applicationId }, orderBy: { createdAt: "asc" } });
    return rows.map((f) => ({ ...f, slot: f.slot as ApplicationFileRow["slot"] }));
  }

  async addFile(row: ApplicationFileRow) {
    await this.db.applicationFile.create({ data: row });
  }

  async removeFile(id: string) {
    await this.db.applicationFile.deleteMany({ where: { id } });
  }

  async openYears(today: string): Promise<OpenYear[]> {
    const day = new Date(`${today}T00:00:00Z`);
    const years = await this.db.academicYear.findMany({
      where: { status: { not: "CLOSED" }, admissionPeriods: { applicationsFrom: { lte: day }, applicationsTo: { gte: day } } },
      orderBy: { startsOn: "asc" },
      include: {
        admissionPeriods: true,
        classes: { orderBy: [{ grade: "asc" }, { createdAt: "asc" }], include: { course: { select: { name: true } }, groups: { select: { shift: true } } } },
      },
    });
    const order: Shift[] = ["MANHA", "TARDE", "NOITE"];
    return years.map((y) => ({
      id: y.id,
      name: y.name,
      from: iso(y.admissionPeriods!.applicationsFrom!),
      to: iso(y.admissionPeriods!.applicationsTo!),
      classes: y.classes.map((c) => ({
        id: c.id,
        grade: c.grade,
        courseName: c.course?.name ?? null,
        description: c.description,
        shifts: order.filter((s) => c.groups.some((g) => g.shift === s)),
      })),
    }));
  }

  async renewalOffer(studentId: string, today: string): Promise<OpenYear[]> {
    // a matrícula ativa mais recente (ano, classe, curso)
    // retained: não transitou (deliberação da direção, ou o resultado calculado) → propõe-se a mesma classe
    const [cur] = await this.db.$queryRaw<{ starts_on: Date; grade: number; course_id: string | null; retained: boolean }[]>`
      SELECT y.starts_on, c.grade, c.course_id,
             coalesce((SELECT d.outcome FROM grading_year_decisions d WHERE d.academic_year_id = y.id AND d.student_id = e.student_id),
                      (SELECT r.computed FROM grading_year_results r WHERE r.academic_year_id = y.id AND r.student_id = e.student_id)) IS NOT DISTINCT FROM 'RETAINED' AS retained
        FROM enrollments e
        JOIN academic_years y ON y.id = e.academic_year_id JOIN school_classes c ON c.id = e.class_id
       WHERE e.student_id = ${studentId}::uuid AND e.status = 'ACTIVE' ORDER BY y.starts_on DESC LIMIT 1`;
    if (!cur) return [];
    const day = new Date(`${today}T00:00:00Z`);
    // o ano seguinte: o primeiro (por início) depois do da matrícula, com renovações abertas hoje
    const years = await this.db.academicYear.findMany({
      where: { status: { not: "CLOSED" }, startsOn: { gt: cur.starts_on }, admissionPeriods: { renewalsFrom: { not: null }, renewalsTo: { not: null } } },
      orderBy: { startsOn: "asc" },
      take: 1,
      include: {
        admissionPeriods: true,
        classes: {
          where: { grade: cur.retained ? cur.grade : cur.grade + 1, ...(cur.course_id ? { courseId: cur.course_id } : {}) },
          orderBy: { createdAt: "asc" },
          include: { course: { select: { name: true } }, groups: { select: { shift: true } } },
        },
      },
    });
    const order: Shift[] = ["MANHA", "TARDE", "NOITE"];
    return years
      .filter((y) => y.admissionPeriods!.renewalsFrom! <= day && y.admissionPeriods!.renewalsTo! >= day)
      .map((y) => ({
        id: y.id,
        name: y.name,
        from: iso(y.admissionPeriods!.renewalsFrom!),
        to: iso(y.admissionPeriods!.renewalsTo!),
        classes: y.classes.map((c) => ({ id: c.id, grade: c.grade, courseName: c.course?.name ?? null, description: c.description, shifts: order.filter((s) => c.groups.some((g) => g.shift === s)) })),
      }));
  }

  async yearName(id: string) {
    return (await this.db.academicYear.findUnique({ where: { id }, select: { name: true } }))?.name ?? null;
  }

  async classLabel(id: string) {
    const c = await this.db.schoolClass.findUnique({ where: { id }, select: { grade: true, course: { select: { name: true } } } });
    return c ? { grade: c.grade, courseName: c.course?.name ?? null } : null;
  }

  /**
   * Numa só transação: o aluno (o mesmo, se já existir para esta conta/encarregado), o encarregado
   * e a relação, o n.º do processo, o estado e o histórico. A versão protege de duas submissões.
   */
  async submit(input: SubmitInput): Promise<SubmitOutcome> {
    try {
      return await this.db.$transaction(async (tx) => {
        const app = await tx.application.findUnique({ where: { id: input.applicationId } });
        if (!app || app.version !== input.expectedVersion || !FAMILY_EDITABLE.includes(app.status as ApplicationStatus)) throw new Stale();
        const now = input.now;
        const birth = new Date(`${input.student.birthDate}T00:00:00Z`);
        const studentFields = { fullName: input.student.fullName, birthDate: birth, gender: input.student.gender, data: input.student.data as Prisma.InputJsonValue, updatedAt: now };

        // ---- o encarregado (a conta GUARDIAN é sempre o encarregado; o aluno maior pode indicar um)
        let guardianId: string | null = null;
        if (input.guardian) {
          const gFields = { fullName: input.guardian.fullName, email: input.guardian.email, phone: input.guardian.phone, data: input.guardian.data as Prisma.InputJsonValue, updatedAt: now };
          if (input.accountKind === "GUARDIAN") {
            const existing = await tx.guardian.findUnique({ where: { accountId: input.accountId } });
            guardianId = existing?.id ?? randomUUID();
            if (existing) await tx.guardian.update({ where: { id: existing.id }, data: gFields });
            else await tx.guardian.create({ data: { id: guardianId, accountId: input.accountId, ...gFields, createdAt: now } });
          } else {
            // aluno maior: o encarregado que indicou (o mesmo, ao reenviar)
            const prev = input.existingStudentId ? await tx.studentGuardian.findFirst({ where: { studentId: input.existingStudentId, guardian: { accountId: null } }, select: { guardianId: true } }) : null;
            guardianId = prev?.guardianId ?? randomUUID();
            if (prev) await tx.guardian.update({ where: { id: guardianId }, data: gFields });
            else await tx.guardian.create({ data: { id: guardianId, ...gFields, createdAt: now } });
          }
        }

        // ---- o aluno: o desta inscrição (ao reenviar), o titular da conta (aluno maior) ou um educando já conhecido do encarregado
        let studentId: string | null = input.existingStudentId;
        if (studentId) {
          // já existe
        } else if (input.accountKind === "STUDENT") {
          studentId = (await tx.student.findUnique({ where: { accountId: input.accountId }, select: { id: true } }))?.id ?? null;
        } else if (guardianId) {
          // um educando já conhecido: pelo BI (único) ou, sem BI, pelo nome e data de nascimento
          const idNumber = normalizedIdNumber(input.student.data.idNumber);
          const [byId] = idNumber
            ? await tx.$queryRaw<{ id: string }[]>`
                SELECT s.id FROM students s JOIN student_guardians sg ON sg.student_id = s.id
                 WHERE s.id_number = ${idNumber} AND sg.guardian_id = ${guardianId}::uuid LIMIT 1`
            : [];
          const known =
            byId ??
            (await tx.student.findFirst({
              where: { birthDate: birth, fullName: { equals: input.student.fullName, mode: "insensitive" }, guardians: { some: { guardianId } } },
              select: { id: true },
            }));
          studentId = known?.id ?? null;
        }
        if (studentId) {
          const dup = await tx.application.findFirst({ where: { studentId, academicYearId: app.academicYearId, status: { in: ACTIVE }, id: { not: app.id } }, select: { number: true } });
          if (dup?.number) throw new Duplicate(dup.number);
          await tx.student.update({ where: { id: studentId }, data: studentFields });
        } else {
          studentId = randomUUID();
          await tx.student.create({ data: { id: studentId, ...studentFields, accountId: input.accountKind === "STUDENT" ? input.accountId : null, status: "CANDIDATE", createdAt: now } });
        }

        if (guardianId) {
          const hasPrimary = await tx.studentGuardian.findFirst({ where: { studentId, isPrimary: true, guardianId: { not: guardianId } }, select: { guardianId: true } });
          const link = {
            relationship: input.guardian!.relationship,
            relationshipOther: input.guardian!.relationship === "Outro" ? input.guardian!.relationshipOther : null,
            isEmergency: true,
            // só o encarregado (conta GUARDIAN) gere o educando menor; o aluno maior gere-se a si próprio
            canManage: input.accountKind === "GUARDIAN",
            isFinancial: input.accountKind === "GUARDIAN",
            updatedAt: now,
          };
          await tx.studentGuardian.upsert({
            where: { studentId_guardianId: { studentId, guardianId } },
            update: link,
            create: { studentId, guardianId, ...link, isPrimary: !hasPrimary, createdAt: now },
          });
        }

        // o n.º e a data da 1.ª submissão mantêm-se ao reenviar
        let number = app.number;
        if (!number) {
          const [{ seq }] = await tx.$queryRaw<{ seq: bigint }[]>`SELECT nextval('application_number_seq') AS seq`;
          number = formatApplicationNumber(input.year, Number(seq));
        }
        const done = await tx.application.updateMany({
          where: { id: app.id, version: input.expectedVersion, status: { in: FAMILY_EDITABLE } },
          data: {
            status: "SUBMITTED",
            number,
            studentId,
            submittedAt: app.submittedAt ?? now,
            termsAcceptedAt: input.termsAcceptedAt,
            legitimacyDeclared: input.legitimacyDeclared,
            currentStep: "revisao",
            version: { increment: 1 },
            updatedAt: now,
          },
        });
        if (done.count !== 1) throw new Stale();
        await tx.applicationHistory.create({
          data: {
            id: randomUUID(),
            applicationId: app.id,
            fromStatus: app.status,
            toStatus: "SUBMITTED",
            actorKind: "FAMILY",
            actorId: input.accountId,
            actorName: input.actorName,
            reason: app.status === "CORRECTION_REQUIRED" ? "Correções enviadas pela família" : app.status === "SUBMITTED" ? "Dados alterados pela família" : null,
            createdAt: now,
          },
        });
        return { ok: true as const, number, studentId };
      });
    } catch (e) {
      if (e instanceof Stale) return { ok: false, reason: "STALE" };
      if (e instanceof Duplicate) return { ok: false, reason: "DUPLICATE", number: e.number };
      // o n.º do BI já é de outro aluno (índice único)
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { ok: false, reason: "ID_NUMBER" };
      throw e;
    }
  }

  async idNumberTaken(idNumber: string, accountId: string, studentId: string | null) {
    const [r] = await this.db.$queryRaw<{ taken: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM students s
         WHERE s.id_number = ${idNumber}
           AND s.id IS DISTINCT FROM ${studentId}::uuid
           AND s.account_id IS DISTINCT FROM ${accountId}::uuid
           AND NOT EXISTS (SELECT 1 FROM student_guardians sg JOIN guardians g ON g.id = sg.guardian_id
                            WHERE sg.student_id = s.id AND g.account_id = ${accountId}::uuid)
      ) AS taken`;
    return !!r?.taken;
  }

  async idNumberOfStaff(idNumber: string, userId: string | null) {
    const [r] = await this.db.$queryRaw<{ staff: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM employees e JOIN school_users u ON u.id = e.user_id
         WHERE e.id_number = ${idNumber} AND e.status NOT IN ('REJECTED', 'TERMINATED') AND u.status <> 'SUSPENDED'
           AND e.user_id IS DISTINCT FROM ${userId}::uuid
      ) AS staff`;
    return !!r?.staff;
  }

  async staffPersonal(userId: string) {
    const e = await this.db.employee.findUnique({ where: { userId }, select: { personal: true } });
    return e ? ((e.personal ?? {}) as Entry) : null;
  }

  async yearOffer(id: string): Promise<OpenYear | null> {
    const y = await this.db.academicYear.findUnique({
      where: { id },
      include: { admissionPeriods: true, classes: { orderBy: [{ grade: "asc" }, { createdAt: "asc" }], include: { course: { select: { name: true } }, groups: { select: { shift: true } } } } },
    });
    if (!y) return null;
    const order: Shift[] = ["MANHA", "TARDE", "NOITE"];
    const p = y.admissionPeriods;
    return {
      id: y.id,
      name: y.name,
      from: p?.applicationsFrom ? iso(p.applicationsFrom) : "",
      to: p?.applicationsTo ? iso(p.applicationsTo) : "",
      classes: y.classes.map((c) => ({ id: c.id, grade: c.grade, courseName: c.course?.name ?? null, description: c.description, shifts: order.filter((s) => c.groups.some((g) => g.shift === s)) })),
    };
  }

  async history(applicationId: string): Promise<DecisionRow[]> {
    const rows = await this.db.applicationHistory.findMany({ where: { applicationId }, orderBy: { createdAt: "asc" } });
    return rows.map(toDecision);
  }

  async lastDecision(applicationId: string) {
    const r = await this.db.applicationHistory.findFirst({ where: { applicationId, actorKind: "STAFF" }, orderBy: { createdAt: "desc" } });
    return r ? toDecision(r) : null;
  }

  async staffList(f: StaffFilters) {
    const q = f.q?.trim();
    const where: Prisma.ApplicationWhereInput = {
      status: { not: "DRAFT" },
      ...(f.processType ? { processType: f.processType } : {}),
      ...(f.yearId ? { academicYearId: f.yearId } : {}),
      ...(f.classId ? { classId: f.classId } : {}),
      ...(q
        ? {
            OR: [
              { number: { contains: q, mode: "insensitive" } },
              { studentData: { path: ["fullName"], string_contains: q } },
              { account: { fullName: { contains: q, mode: "insensitive" } } },
              { student: { fullName: { contains: q, mode: "insensitive" } } },
            ],
          }
        : {}),
    };
    const [total, rows, grouped] = await Promise.all([
      this.db.application.count({ where: { ...where, ...(f.status ? { status: f.status } : {}) } }),
      this.db.application.findMany({
        where: { ...where, ...(f.status ? { status: f.status } : {}) },
        orderBy: [{ submittedAt: "desc" }],
        skip: (f.page - 1) * f.pageSize,
        take: f.pageSize,
        include: {
          account: { select: { fullName: true, kind: true } },
          academicYear: { select: { name: true } },
          schoolClass: { select: { grade: true, course: { select: { name: true } } } },
        },
      }),
      this.db.application.groupBy({ by: ["status"], where, _count: { _all: true } }),
    ]);
    return {
      total,
      counts: Object.fromEntries(grouped.map((g) => [g.status, g._count._all])) as Partial<Record<ApplicationStatus, number>>,
      rows: rows.map((r) => ({
        id: r.id,
        number: r.number,
        processType: r.processType as ProcessType,
        status: r.status as ApplicationStatus,
        currentStep: r.currentStep as StepKey,
        studentName: typeof json(r.studentData).fullName === "string" ? (json(r.studentData).fullName as string) : null,
        yearName: r.academicYear?.name ?? null,
        grade: r.schoolClass?.grade ?? null,
        courseName: r.schoolClass?.course?.name ?? null,
        submittedAt: r.submittedAt,
        updatedAt: r.updatedAt,
        applicantName: r.account.fullName,
        applicantKind: r.account.kind as "GUARDIAN" | "STUDENT",
      })),
    };
  }

  async yearsWithApplications() {
    const years = await this.db.academicYear.findMany({
      where: { applications: { some: { status: { not: "DRAFT" } } } },
      orderBy: { startsOn: "desc" },
      select: { id: true, name: true, classes: { orderBy: [{ grade: "asc" }, { createdAt: "asc" }], select: { id: true, grade: true, course: { select: { name: true } } } } },
    });
    return years.map((y) => ({ id: y.id, name: y.name, classes: y.classes.map((c) => ({ id: c.id, grade: c.grade, courseName: c.course?.name ?? null })) }));
  }

  async applicant(accountId: string) {
    const a = await this.db.familyAccount.findUnique({ where: { id: accountId }, select: { id: true, fullName: true, email: true, phone: true, kind: true, birthDate: true } });
    return a ? { ...a, kind: a.kind as "GUARDIAN" | "STUDENT", birthDate: a.birthDate ? iso(a.birthDate) : null } : null;
  }

  async decide(input: Parameters<ApplicationsRepository["decide"]>[0]) {
    return this.db.$transaction(async (tx) => {
      const app = await tx.application.findUnique({ where: { id: input.applicationId }, select: { status: true, accountId: true, studentId: true, studentData: true, number: true, processType: true } });
      if (!app || !input.from.includes(app.status as ApplicationStatus)) return false;
      const done = await tx.application.updateMany({ where: { id: input.applicationId, status: app.status }, data: { status: input.to, version: { increment: 1 }, updatedAt: input.now } });
      if (done.count !== 1) return false;
      await tx.applicationHistory.create({
        data: {
          id: randomUUID(),
          applicationId: input.applicationId,
          fromStatus: app.status,
          toStatus: input.to,
          actorKind: "STAFF",
          actorId: input.actorId,
          actorName: input.actorName,
          reason: input.reason,
          notes: input.notes,
          steps: input.steps,
          createdAt: input.now,
        },
      });
      // o aviso na área da família (correções pedidas, aprovada, rejeitada)
      const note = DECISION_NOTE[input.to];
      if (note) {
        const name = String(json(app.studentData).fullName ?? "o aluno");
        const what = app.processType === "RENOVACAO" ? "renovação" : "inscrição";
        await notifyFamily(tx, {
          accountId: app.accountId,
          kind: note.kind,
          title: note.title(what, name),
          body: input.reason ?? note.body(what),
          link: `/familia/inscricoes/${input.applicationId}`,
          studentId: app.studentId,
          now: input.now,
        });
      }
      return true;
    });
  }

  async record(type: string, subjectId: string, actorId: string | null, details: Record<string, unknown>, now: Date) {
    await this.db.schoolActivity.create({ data: { id: randomUUID(), type, subjectId, actorId, details: details as Prisma.InputJsonValue, occurredAt: now } });
  }
}
