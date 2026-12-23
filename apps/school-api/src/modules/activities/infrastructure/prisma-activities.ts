import { Prisma, type PrismaClient } from ".prisma/tenant-client";
import type { ActivityKind, ActivityStatus } from "../domain/activities";

export interface ActivityRow {
  id: string;
  yearId: string;
  groupId: string;
  groupName: string;
  grade: number;
  courseName: string | null;
  subjectId: string;
  subjectName: string;
  subjectColor: string;
  employeeId: string | null;
  teacherName: string | null;
  kind: ActivityKind;
  title: string;
  instructions: string | null;
  dueOn: string;
  assessmentId: string | null;
  assessmentPeriod: number | null;
  fileKey: string | null;
  fileName: string | null;
  fileMime: string | null;
  fileSize: number | null;
  status: ActivityStatus;
  cancelReason: string | null;
  createdByName: string | null;
  createdAt: Date;
}
/** Uma disciplina que o professor dá numa turma (no ano). */
export interface TeachingRow {
  yearId: string;
  yearName: string;
  yearStatus: string;
  yearEndsOn: string;
  groupId: string;
  groupName: string;
  grade: number;
  courseName: string | null;
  subjectId: string;
  subjectName: string;
  subjectColor: string;
  students: number;
}

const ACTIVITY = Prisma.sql`
  SELECT a.id, a.academic_year_id AS "yearId", a.group_id AS "groupId", g.name AS "groupName", c.grade, co.name AS "courseName",
         a.subject_id AS "subjectId", su.name AS "subjectName", su.color AS "subjectColor", a.employee_id AS "employeeId", e.full_name AS "teacherName",
         a.kind, a.title, a.instructions, to_char(a.due_on, 'YYYY-MM-DD') AS "dueOn", a.assessment_id AS "assessmentId", ga.period_position AS "assessmentPeriod",
         a.file_key AS "fileKey", a.file_name AS "fileName", a.file_mime AS "fileMime", a.file_size AS "fileSize", a.status, a.cancel_reason AS "cancelReason",
         a.created_by_name AS "createdByName", a.created_at AS "createdAt"
    FROM teacher_activities a JOIN class_groups g ON g.id = a.group_id JOIN school_classes c ON c.id = g.class_id LEFT JOIN courses co ON co.id = c.course_id
    JOIN subjects su ON su.id = a.subject_id LEFT JOIN employees e ON e.id = a.employee_id LEFT JOIN grading_assessments ga ON ga.id = a.assessment_id`;
/** os alunos que a conta pode ver: o próprio (aluno maior, com conta) e os menores que o encarregado gere */
const MANAGED = (accountId: string, today: string) => Prisma.sql`(
  SELECT st.id FROM students st WHERE st.account_id = ${accountId}::uuid
  UNION
  SELECT sg.student_id FROM student_guardians sg JOIN guardians gu ON gu.id = sg.guardian_id JOIN students st ON st.id = sg.student_id
   WHERE gu.account_id = ${accountId}::uuid AND sg.can_manage AND ${today}::date < (st.birth_date + interval '18 years')::date)`;

/** Atividades dos professores (BD do colégio). */
export class PrismaActivitiesRepository {
  constructor(private readonly db: PrismaClient) {}
  static for(db: PrismaClient) {
    return new PrismaActivitiesRepository(db);
  }

  async employeeOfUser(userId: string) {
    const r = await this.db.$queryRaw<{ id: string; fullName: string }[]>`SELECT id, full_name AS "fullName" FROM employees WHERE user_id = ${userId}::uuid`;
    return r[0] ?? null;
  }
  /** As disciplinas que o professor dá nos anos letivos abertos (a mais recente primeiro). */
  teaching(employeeId: string) {
    return this.db.$queryRaw<TeachingRow[]>`
      SELECT y.id AS "yearId", y.name AS "yearName", y.status AS "yearStatus", to_char(y.ends_on, 'YYYY-MM-DD') AS "yearEndsOn",
             g.id AS "groupId", g.name AS "groupName", c.grade, co.name AS "courseName", su.id AS "subjectId", su.name AS "subjectName", su.color AS "subjectColor",
             (SELECT count(*)::int FROM enrollments en WHERE en.group_id = g.id AND en.status = 'ACTIVE') AS students
        FROM group_teachers gt JOIN class_groups g ON g.id = gt.group_id JOIN academic_years y ON y.id = g.academic_year_id AND y.status <> 'CLOSED'
        JOIN school_classes c ON c.id = g.class_id LEFT JOIN courses co ON co.id = c.course_id JOIN subjects su ON su.id = gt.subject_id
       WHERE gt.employee_id = ${employeeId}::uuid
       ORDER BY y.starts_on DESC, c.grade, co.name NULLS FIRST, g.name, su.name`;
  }
  periods(yearId: string) {
    return this.db.$queryRaw<{ position: number; startsOn: string; endsOn: string }[]>`
      SELECT position, to_char(starts_on, 'YYYY-MM-DD') AS "startsOn", to_char(ends_on, 'YYYY-MM-DD') AS "endsOn" FROM academic_periods WHERE academic_year_id = ${yearId}::uuid ORDER BY position`;
  }

  list(f: { employeeId?: string; groupId?: string; groupIds?: string[]; includeCancelled?: boolean }) {
    const parts: Prisma.Sql[] = [Prisma.sql`true`];
    if (f.employeeId) parts.push(Prisma.sql`a.employee_id = ${f.employeeId}::uuid`);
    if (f.groupId) parts.push(Prisma.sql`a.group_id = ${f.groupId}::uuid`);
    if (f.groupIds) parts.push(f.groupIds.length ? Prisma.sql`a.group_id = ANY(${f.groupIds}::uuid[])` : Prisma.sql`false`);
    if (!f.includeCancelled) parts.push(Prisma.sql`a.status = 'PUBLISHED'`);
    return this.db.$queryRaw<ActivityRow[]>`${ACTIVITY} WHERE ${Prisma.join(parts, " AND ")} ORDER BY a.due_on DESC, a.created_at DESC LIMIT 300`;
  }
  async activity(id: string): Promise<ActivityRow | null> {
    return (await this.db.$queryRaw<ActivityRow[]>`${ACTIVITY} WHERE a.id = ${id}::uuid`)[0] ?? null;
  }
  async insert(a: { id: string; yearId: string; groupId: string; subjectId: string; employeeId: string; kind: ActivityKind; title: string; instructions: string | null; dueOn: string; assessmentId: string | null; file: { key: string; name: string; mime: string; size: number; sha256: string } | null; byId: string; byName: string | null }, now: Date) {
    await this.db.$executeRaw`
      INSERT INTO teacher_activities (id, academic_year_id, group_id, subject_id, employee_id, kind, title, instructions, due_on, assessment_id,
                                      file_key, file_name, file_mime, file_size, file_sha256, status, created_by_id, created_by_name, created_at, updated_at)
      VALUES (${a.id}::uuid, ${a.yearId}::uuid, ${a.groupId}::uuid, ${a.subjectId}::uuid, ${a.employeeId}::uuid, ${a.kind}, ${a.title}, ${a.instructions}, ${a.dueOn}::date, ${a.assessmentId}::uuid,
              ${a.file?.key ?? null}, ${a.file?.name ?? null}, ${a.file?.mime ?? null}, ${a.file?.size ?? null}, ${a.file?.sha256 ?? null}, 'PUBLISHED', ${a.byId}::uuid, ${a.byName}, ${now}, ${now})`;
  }
  async cancel(id: string, reason: string, now: Date) {
    return (await this.db.$executeRaw`UPDATE teacher_activities SET status = 'CANCELLED', cancel_reason = ${reason}, updated_at = ${now} WHERE id = ${id}::uuid AND status = 'PUBLISHED'`) === 1;
  }

  /** Os alunos que a conta pode ver, com a turma de cada um (matrícula ativa). */
  familyStudents(accountId: string, today: string) {
    return this.db.$queryRaw<{ id: string; name: string; groupId: string | null }[]>`
      SELECT st.id, st.full_name AS name, (SELECT en.group_id FROM enrollments en WHERE en.student_id = st.id AND en.status = 'ACTIVE' ORDER BY en.enrolled_at DESC LIMIT 1) AS "groupId"
        FROM students st WHERE st.id IN ${MANAGED(accountId, today)} ORDER BY lower(st.full_name)`;
  }
  /** A quem avisar de uma atividade da turma: por aluno, o encarregado que gere (menor) ou o próprio (maior, com conta). */
  recipients(groupId: string, today: string) {
    return this.db.$queryRaw<{ accountId: string; studentId: string; firstName: string }[]>`
      WITH rec AS (
        SELECT st.id AS student_id, st.account_id FROM students st WHERE st.account_id IS NOT NULL
        UNION
        SELECT sg.student_id, gu.account_id FROM student_guardians sg JOIN guardians gu ON gu.id = sg.guardian_id JOIN students st ON st.id = sg.student_id
         WHERE sg.can_manage AND gu.account_id IS NOT NULL AND ${today}::date < (st.birth_date + interval '18 years')::date
      )
      SELECT DISTINCT fa.id AS "accountId", st.id AS "studentId", split_part(st.full_name, ' ', 1) AS "firstName"
        FROM enrollments en JOIN students st ON st.id = en.student_id JOIN rec ON rec.student_id = st.id JOIN family_accounts fa ON fa.id = rec.account_id AND fa.status = 'ACTIVE'
       WHERE en.group_id = ${groupId}::uuid AND en.status = 'ACTIVE'`;
  }
}
