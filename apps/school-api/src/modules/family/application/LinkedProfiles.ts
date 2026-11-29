import { randomBytes } from "node:crypto";
import type { Clock, IdGenerator, PasswordHasher } from "../../../../../../libs/kernel/src/application/ports";
import { fail, ok, type Result } from "../../../../../../libs/kernel/src/domain/Result";
import { ACCOUNT_KINDS, ADULT_AGE, type AccountKind, type FamilyError, familyError, isAccountKind, isAdult, luandaToday } from "../domain/family";
import type { ClientInfo, FamilyAuth } from "./FamilyAuth";
import type { FamilyAccountRow, FamilyRepository, School } from "./ports";

/** Quem está na área da equipa (conta de funcionário). */
export interface StaffPerson {
  id: string;
  fullName: string;
  email: string | null;
  /** sessão de suporte EduFlow: não é a pessoa (nunca muda de perfil) */
  support: boolean;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/**
 * CONTA ÚNICA · o funcionário que também é encarregado de educação ou aluno maior de idade tem uma só
 * conta: entra na área da equipa (senha + 2FA) e muda de perfil lá dentro. O perfil de família fica
 * ligado à conta de funcionário (family_accounts.user_id) e não tem senha própria enquanto ela estiver ativa.
 *   ver     → o perfil que já tem (ou se pode criar um)
 *   criar   → liga a conta de família que já existe da mesma pessoa (mesmo email ou mesmo BI) ou cria-a
 *   mudar   → abre a sessão da área da família sem pedir outra senha
 */
export class LinkedProfiles {
  constructor(
    private readonly auth: FamilyAuth,
    private readonly hasher: PasswordHasher,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  private profile(a: FamilyAccountRow) {
    return { id: a.id, kind: a.kind, kindLabel: ACCOUNT_KINDS[a.kind].label, fullName: a.fullName, email: a.email, status: a.status };
  }

  async view(repo: FamilyRepository, staff: StaffPerson): Promise<Result<{ profile: ReturnType<LinkedProfiles["profile"]> | null; available: boolean; birthDate: string | null }, FamilyError>> {
    if (staff.support) return ok({ profile: null, available: false, birthDate: null });
    const linked = await repo.byUser(staff.id);
    if (linked) return ok({ profile: this.profile(linked), available: true, birthDate: linked.birthDate });
    const employee = await repo.employeeOfUser(staff.id);
    const birthDate = typeof employee?.personal.birthDate === "string" && ISO.test(employee.personal.birthDate) ? employee.personal.birthDate : null;
    return ok({ profile: null, available: !!staff.email, birthDate });
  }

  async create(repo: FamilyRepository, staff: StaffPerson, input: { kind: string; birthDate?: string | null }) {
    if (staff.support) return fail(familyError("FORBIDDEN", "Uma sessão de suporte não cria perfis."));
    if (!staff.email) return fail(familyError("INVALID_INPUT", "A sua conta não tem email: peça ao responsável do colégio para o acrescentar."));
    if (await repo.byUser(staff.id)) return fail(familyError("PROFILE_EXISTS", "Já tem um perfil de família ligado a esta conta."));
    const now = this.clock.now();

    // a mesma pessoa já tem conta de família (mesmo email ou mesmo BI): liga-se essa, não se cria outra
    const same = await repo.samePersonAccount(staff.id);
    if (same) {
      if (!(await repo.linkUser(same.id, staff.id, now))) return fail(familyError("PROFILE_EXISTS", "Já tem um perfil de família ligado a esta conta."));
      if (same.status === "PENDING") await repo.update(same.id, { status: "ACTIVE", activatedAt: now, now });
      await repo.record("FAMILY_PROFILE_LINKED", same.id, staff.id, { userId: staff.id, kind: same.kind }, now);
      return ok({ profile: this.profile({ ...(await repo.byId(same.id))! }), linkedExisting: true });
    }

    if (!isAccountKind(input.kind)) return fail(familyError("INVALID_INPUT", "Escolha o perfil: encarregado de educação ou aluno maior de idade."));
    const kind: AccountKind = input.kind;
    let birthDate: string | null = null;
    if (kind === "STUDENT") {
      // a data de nascimento: a da ficha do RH (se houver), senão a indicada; a maioridade decide-se aqui
      const employee = await repo.employeeOfUser(staff.id);
      const fromHr = typeof employee?.personal.birthDate === "string" ? employee.personal.birthDate : null;
      const raw = (fromHr ?? input.birthDate ?? "").trim();
      const today = luandaToday(now);
      if (!ISO.test(raw) || Number.isNaN(Date.parse(`${raw}T00:00:00Z`)) || raw > today) return fail(familyError("INVALID_INPUT", "Indique uma data de nascimento válida."));
      if (!isAdult(raw, today)) return fail(familyError("UNDER_AGE", `O perfil de aluno na própria conta é só para maiores de ${ADULT_AGE} anos.`));
      birthDate = raw;
    }
    if (await repo.byEmail(staff.email.toLowerCase())) return fail(familyError("PROFILE_EXISTS", "Já existe uma conta da área da família com o seu email. Fale com a secretaria."));
    const employee = await repo.employeeOfUser(staff.id);
    const id = this.ids.next();
    // sem senha própria: entra-se sempre pela área da equipa
    const passwordHash = await this.hasher.hash(randomBytes(32).toString("base64url"));
    await repo.create({ id, email: staff.email.toLowerCase(), fullName: employee?.fullName ?? staff.fullName, phone: employee?.phone ?? null, passwordHash, kind, birthDate, now, userId: staff.id, status: "ACTIVE" });
    await repo.record("FAMILY_ACCOUNT_CREATED", id, staff.id, { kind, linkedUserId: staff.id }, now);
    return ok({ profile: this.profile((await repo.byId(id))!), linkedExisting: false });
  }

  async open(repo: FamilyRepository, school: School, staff: StaffPerson, client: ClientInfo) {
    if (staff.support) return fail(familyError("FORBIDDEN", "Uma sessão de suporte não muda de perfil."));
    const account = await repo.byUser(staff.id);
    if (!account) return fail(familyError("PROFILE_NOT_FOUND", "Ainda não tem perfil de família. Crie-o primeiro."));
    if (account.status === "SUSPENDED") return fail(familyError("ACCOUNT_SUSPENDED", "Este perfil está suspenso. Fale com a secretaria do colégio."));
    return ok(await this.auth.openSession(repo, school, account, client));
  }
}
