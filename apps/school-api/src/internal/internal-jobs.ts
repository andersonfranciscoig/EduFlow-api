import { JwtService } from "@nestjs/jwt";

/**
 * N3 · TAREFAS À MÃO. No plano gratuito o school-api dorme e os temporizadores não disparam; o painel pede
 * ao platform-api, que assina um pedido curto para AQUELA tarefa. Mesma chave dos bilhetes de suporte (o
 * school-api só tem a PÚBLICA), mas com uma audiência própria: um bilhete de suporte não serve aqui, nem
 * este lá.
 */
export const JOB_TOKEN = { ISSUER: "eduflow:platform", AUDIENCE: "eduflow:school-jobs", MAX_TTL_SECONDS: 120 } as const;

/** As tarefas do school-api que o painel pode correr. */
export const SCHOOL_JOBS = ["SCHOOL_DAILY", "SCHOOL_SNAPSHOTS"] as const;
export type SchoolJob = (typeof SCHOOL_JOBS)[number];
export const isSchoolJob = (j: string): j is SchoolJob => (SCHOOL_JOBS as readonly string[]).includes(j);

export class JobTokenVerifier {
  private readonly jwt: JwtService;
  constructor(publicKey: string) {
    this.jwt = new JwtService({ publicKey, verifyOptions: { algorithms: ["ES256"] } });
  }

  /** Quem pediu (da equipa), se o pedido for válido e para esta tarefa; senão null. */
  async verify(token: string, job: SchoolJob): Promise<{ staffId: string; staffName: string } | null> {
    if (!token) return null;
    try {
      const p = await this.jwt.verifyAsync<{ sub?: string; name?: string; job?: string; iat?: number; exp?: number }>(token, {
        issuer: JOB_TOKEN.ISSUER,
        audience: JOB_TOKEN.AUDIENCE,
        algorithms: ["ES256"],
      });
      if (!p.iat || !p.exp || p.exp - p.iat > JOB_TOKEN.MAX_TTL_SECONDS) return null;
      if (p.job !== job || !p.sub || !p.name) return null;
      return { staffId: p.sub, staffName: p.name.slice(0, 120) };
    } catch {
      return null;
    }
  }
}
