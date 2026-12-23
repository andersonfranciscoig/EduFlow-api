import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from ".prisma/tenant-client";

/** Uma prova do calendário publicado com prazo de lançamento, e quantas notas já tem. */
export interface DeadlineExamRow {
  seasonId: string;
  seasonName: string;
  period: number;
  dueOn: string;
  examId: string;
  examDay: string;
  groupId: string;
  groupName: string;
  grade: number;
  courseName: string | null;
  subjectId: string;
  subjectName: string;
  teacherId: string | null;
  teacherName: string | null;
  students: number;
  assessmentId: string | null;
  marked: number;
}
export interface DeadlineRequestRow {
  id: string;
  seasonId: string;
  seasonName: string;
  seasonDueOn: string | null;
  groupId: string;
  groupName: string;
  grade: number;
  courseName: string | null;
  subjectId: string;
  subjectName: string;
  employeeId: string | null;
  teacherName: string | null;
  requestedByName: string | null;
  reason: string;
  status: "PENDING" | "APPROVED" | "REJECTED";
  dueOn: string | null;
  decisionNote: string | null;
  decidedByName: string | null;
  decidedAt: Date | null;
  createdAt: Date;
}

const EXAMS = Prisma.sql`
  SELECT s.id AS "seasonId", s.name AS "seasonName", s.period_position AS period, to_char(s.marks_due_on, 'YYYY-MM-DD') AS "dueOn",
         e.id AS "examId", to_char(e.day, 'YYYY-MM-DD') AS "examDay", e.group_id AS "groupId", g.name AS "groupName", c.grade, co.name AS "courseName",
         e.subject_id AS "subjectId", su.name AS "subjectName", coalesce(gt.employee_id, e.teacher_id) AS "teacherId", t.full_name AS "teacherName",
         (SELECT count(*)::int FROM enrollments en WHERE en.group_id = e.group_id AND en.status = 'ACTIVE') AS students,
         a.id AS "assessmentId",
         (SELECT count(*)::int FROM grading_marks m JOIN enrollments en ON en.student_id = m.student_id AND en.group_id = e.group_id AND en.status = 'ACTIVE' WHERE m.assessment_id = a.id) AS marked
    FROM exams e JOIN exam_seasons s ON s.id = e.season_id AND s.status = 'PUBLISHED' AND s.marks_due_on IS NOT NULL
    JOIN class_groups g ON g.id = e.group_id JOIN school_classes c ON c.id = g.class_id LEFT JOIN courses co ON co.id = c.course_id
    JOIN subjects su ON su.id = e.subject_id
    LEFT JOIN group_teachers gt ON gt.group_id = e.group_id AND gt.subject_id = e.subject_id
    LEFT JOIN employees t ON t.id = coalesce(gt.employee_id, e.teacher_id)
    LEFT JOIN grading_assessments a ON a.exam_id = e.id`;

const REQUESTS = Prisma.sql`
  SELECT r.id, r.season_id AS "seasonId", s.name AS "seasonName", to_char(s.marks_due_on, 'YYYY-MM-DD') AS "seasonDueOn",
         r.group_id AS "groupId", g.name AS "groupName", c.grade, co.name AS "courseName", r.subject_id AS "subjectId", su.name AS "subjectName",
         r.employee_id AS "employeeId", t.full_name AS "teacherName", r.requested_by_name AS "requestedByName", r.reason, r.status,
         to_char(r.due_on, 'YYYY-MM-DD') AS "dueOn", r.decision_note AS "decisionNote", r.decided_by_name AS "decidedByName", r.decided_at AS "decidedAt", r.created_at AS "createdAt"
    FROM marks_deadline_requests r JOIN exam_seasons s ON s.id = r.season_id
    JOIN class_groups g ON g.id = r.group_id JOIN school_classes c ON c.id = g.class_id LEFT JOIN courses co ON co.id = c.course_id
    JOIN subjects su ON su.id = r.subject_id LEFT JOIN employees t ON t.id = r.employee_id`;

/** Prazo de lançamento das notas das provas: o que falta, os pedidos fora do prazo e quem decide. */
export class PrismaMarksDeadlinesRepository {
  constructor(private readonly db: PrismaClient) {}
  static for(db: PrismaClient) {
    return new PrismaMarksDeadlinesRepository(db);
  }

  async currentYear(today: string) {
    const r = await this.db.$queryRaw<{ id: string; name: string; status: string }[]>`
      SELECT id, name, status FROM academic_years WHERE status = 'ACTIVE' OR (status <> 'CLOSED' AND ends_on >= ${today}::date)
       ORDER BY (status = 'ACTIVE') DESC, starts_on LIMIT 1`;
    return r[0] ?? null;
  }
  years() {
    return this.db.$queryRaw<{ id: string; name: string; status: string }[]>`SELECT id, name, status FROM academic_years ORDER BY starts_on DESC`;
  }
  async employeeOfUser(userId: string) {
    const r = await this.db.$queryRaw<{ id: string; fullName: string }[]>`SELECT id, full_name AS "fullName" FROM employees WHERE user_id = ${userId}::uuid`;
    return r[0] ?? null;
  }
  async userName(userId: string) {
    const r = await this.db.$queryRaw<{ name: string }[]>`SELECT full_name AS name FROM school_users WHERE id = ${userId}::uuid`;
    return r[0]?.name ?? null;
  }

  /** As provas (não canceladas) das épocas publicadas com prazo, num ano (ou só as de um professor). */
  exams(yearId: string, employeeId: string | null = null) {
    const mine = employeeId ? Prisma.sql`AND coalesce(gt.employee_id, e.teacher_id) = ${employeeId}::uuid` : Prisma.empty;
    return this.db.$queryRaw<DeadlineExamRow[]>`${EXAMS} WHERE s.academic_year_id = ${yearId}::uuid AND e.status <> 'CANCELLED' ${mine} ORDER BY s.marks_due_on, c.grade, co.name NULLS FIRST, g.name, su.name, e.day`;
  }
  /** As provas das épocas cujo prazo é num dia (para o lembrete), em todos os anos abertos. */
  examsDueOn(day: string) {
    return this.db.$queryRaw<DeadlineExamRow[]>`${EXAMS} JOIN academic_years y ON y.id = s.academic_year_id AND y.status <> 'CLOSED' WHERE s.marks_due_on = ${day}::date AND e.status <> 'CANCELLED'`;
  }
  /** A época × turma × disciplina: o professor e o prazo (para validar um pedido). */
  async book(seasonId: string, groupId: string, subjectId: string) {
    const r = await this.db.$queryRaw<{ seasonName: string; status: string; dueOn: string | null; yearStatus: string; teacherId: string | null; exams: number }[]>`
      SELECT s.name AS "seasonName", s.status, to_char(s.marks_due_on, 'YYYY-MM-DD') AS "dueOn", y.status AS "yearStatus",
             (SELECT gt.employee_id FROM group_teachers gt WHERE gt.group_id = ${groupId}::uuid AND gt.subject_id = ${subjectId}::uuid) AS "teacherId",
             (SELECT count(*)::int FROM exams e WHERE e.season_id = s.id AND e.group_id = ${groupId}::uuid AND e.subject_id = ${subjectId}::uuid AND e.status <> 'CANCELLED') AS exams
        FROM exam_seasons s JOIN academic_years y ON y.id = s.academic_year_id WHERE s.id = ${seasonId}::uuid`;
    return r[0] ?? null;
  }

  requests(yearId: string, employeeId: string | null = null) {
    const mine = employeeId ? Prisma.sql`AND r.employee_id = ${employeeId}::uuid` : Prisma.empty;
    return this.db.$queryRaw<DeadlineRequestRow[]>`${REQUESTS} WHERE s.academic_year_id = ${yearId}::uuid ${mine} ORDER BY (r.status = 'PENDING') DESC, r.created_at DESC`;
  }
  async request(id: string) {
    return (await this.db.$queryRaw<DeadlineRequestRow[]>`${REQUESTS} WHERE r.id = ${id}::uuid`)[0] ?? null;
  }
  async pending(seasonId: string, groupId: string, subjectId: string) {
    const r = await this.db.$queryRaw<{ id: string }[]>`
      SELECT id FROM marks_deadline_requests WHERE season_id = ${seasonId}::uuid AND group_id = ${groupId}::uuid AND subject_id = ${subjectId}::uuid AND status = 'PENDING'`;
    return r[0]?.id ?? null;
  }
  async extension(seasonId: string, groupId: string, subjectId: string) {
    const r = await this.db.$queryRaw<{ until: string | null }[]>`
      SELECT to_char(max(due_on), 'YYYY-MM-DD') AS until FROM marks_deadline_requests
       WHERE season_id = ${seasonId}::uuid AND group_id = ${groupId}::uuid AND subject_id = ${subjectId}::uuid AND status = 'APPROVED'`;
    return r[0]?.until ?? null;
  }
  /** Um pedido novo (o índice único recusa um segundo pendente: devolve null). */
  async addRequest(r: { seasonId: string; groupId: string; subjectId: string; employeeId: string | null; byId: string | null; byName: string | null; reason: string }, now: Date) {
    const id = randomUUID();
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      INSERT INTO marks_deadline_requests (id, season_id, group_id, subject_id, employee_id, requested_by_id, requested_by_name, reason, status, created_at)
      VALUES (${id}::uuid, ${r.seasonId}::uuid, ${r.groupId}::uuid, ${r.subjectId}::uuid, ${r.employeeId}::uuid, ${r.byId}::uuid, ${r.byName}, ${r.reason}, 'PENDING', ${now})
      ON CONFLICT (season_id, group_id, subject_id) WHERE status = 'PENDING' DO NOTHING RETURNING id`;
    return rows[0]?.id ?? null;
  }
  /** Decide um pedido ainda pendente (false = já tinha sido decidido). */
  async decide(id: string, d: { status: "APPROVED" | "REJECTED"; dueOn: string | null; note: string | null; byId: string | null; byName: string | null }, now: Date) {
    const n = await this.db.$executeRaw`
      UPDATE marks_deadline_requests SET status = ${d.status}, due_on = ${d.dueOn}::date, decision_note = ${d.note}, decided_by_id = ${d.byId}::uuid, decided_by_name = ${d.byName}, decided_at = ${now}
       WHERE id = ${id}::uuid AND status = 'PENDING'`;
    return n === 1;
  }
  /** Quem decide os pedidos: o responsável do colégio e quem tem a permissão de validar as classificações. */
  async deciders() {
    const r = await this.db.$queryRaw<{ id: string }[]>`
      SELECT u.id FROM school_users u WHERE u.status = 'ACTIVE'
         AND (u.is_owner OR EXISTS (SELECT 1 FROM school_user_permissions p WHERE p.user_id = u.id AND p.permission = 'grading.results.validate'))`;
    return r.map((x) => x.id);
  }
}
