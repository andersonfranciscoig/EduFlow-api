import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from ".prisma/tenant-client";
import type { AccessEmployee, PortalAccessRepository } from "../application/PortalAccess";

const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

export class PrismaPortalAccess implements PortalAccessRepository {
  constructor(private readonly db: PrismaClient) {}

  async employee(id: string) {
    const e = await this.db.employee.findUnique({ where: { id }, select: { id: true, fullName: true, email: true, status: true, userId: true, employeeType: { select: { name: true, systemRole: true } } } });
    if (!e) return null;
    const { employeeType, ...rest } = e;
    // sem tipo: como até aqui (conta de professor)
    return { ...rest, typeName: employeeType?.name ?? null, systemRole: (employeeType?.systemRole ?? "PROFESSOR") as AccessEmployee["systemRole"] };
  }

  private async userRow(where: { id: string } | { email: string }) {
    const u = await this.db.schoolUser.findUnique({ where, select: { id: true, status: true, isOwner: true, role: true, employee: { select: { id: true } } } });
    return u ? { id: u.id, status: u.status, isOwner: u.isOwner, role: u.role, employeeId: u.employee?.id ?? null } : null;
  }

  userByEmail(email: string) {
    return this.userRow({ email: email.toLowerCase() });
  }

  user(id: string) {
    return this.userRow({ id });
  }

  async link(employeeId: string, userId: string) {
    try {
      await this.db.employee.update({ where: { id: employeeId }, data: { userId } });
      // conta única: a conta de família da mesma pessoa (o BI do funcionário = o do aluno titular ou o do
      // encarregado dessa conta) fica ligada a esta conta de equipa — não se cria uma segunda pessoa
      await this.db.$executeRaw`
        UPDATE family_accounts SET user_id = ${userId}::uuid, updated_at = now()
         WHERE id = (
           SELECT f.id FROM family_accounts f JOIN employees e ON e.id = ${employeeId}::uuid AND e.id_number IS NOT NULL
            WHERE f.user_id IS NULL
              AND (EXISTS (SELECT 1 FROM students s WHERE s.account_id = f.id AND s.id_number = e.id_number)
                   OR EXISTS (SELECT 1 FROM guardians g WHERE g.account_id = f.id AND g.id_number = e.id_number))
            ORDER BY f.created_at LIMIT 1)
           AND NOT EXISTS (SELECT 1 FROM family_accounts x WHERE x.user_id = ${userId}::uuid)`;
      return { ok: true as const };
    } catch (e) {
      if (isUnique(e)) return { ok: false as const, reason: "taken" as const };
      throw e;
    }
  }

  async unlink(employeeId: string) {
    await this.db.employee.update({ where: { id: employeeId }, data: { userId: null } });
  }

  async addHistory(h: { employeeId: string; status: string; actorId: string | null; actorName: string | null; reason: string; now: Date }) {
    await this.db.employeeApprovalHistory.create({
      data: { id: randomUUID(), subjectType: "EMPLOYEE", subjectId: h.employeeId, fromStatus: h.status, toStatus: h.status, actorId: h.actorId, actorName: h.actorName, reason: h.reason, createdAt: h.now },
    });
  }
}
