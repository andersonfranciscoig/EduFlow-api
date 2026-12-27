import { randomUUID } from "node:crypto";
import { JwtService } from "@nestjs/jwt";

/** O school-api verifica com a chave PÚBLICA dos bilhetes de suporte, mas só aceita esta audiência. */
const ISSUER = "eduflow:platform";
const AUDIENCE = "eduflow:school-jobs";

/**
 * Pede ao school-api que corra uma tarefa (N3). Primeiro acorda-o (plano gratuito: pode levar ~1 min) e
 * só depois assina o pedido, curto e só para aquela tarefa.
 */
export class SchoolApiJobsClient {
  private readonly jwt: JwtService;

  constructor(
    privateKey: string,
    /** ex.: https://eduflow-school-api.onrender.com/api (sem ele, as tarefas dos colégios ficam por configurar) */
    private readonly baseUrl: string | null,
  ) {
    this.jwt = new JwtService({ privateKey, signOptions: { algorithm: "ES256" } });
  }

  get configured() {
    return !!this.baseUrl;
  }

  async run(job: string, staff: { id: string; name: string }): Promise<{ failed: number; summary: string }> {
    if (!this.baseUrl) throw new Error("Falta SCHOOL_API_URL no platform-api.");
    // acordar (o pedido assinado expira depressa: não pode ficar à espera do arranque)
    await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(180_000) }).catch(() => {
      throw new Error("O school-api não respondeu (pode estar a arrancar: tente daqui a 1 minuto).");
    });
    const token = await this.jwt.signAsync({ job, name: staff.name }, { subject: staff.id, issuer: ISSUER, audience: AUDIENCE, expiresIn: 60, jwtid: randomUUID() });
    const res = await fetch(`${this.baseUrl}/v1/internal/jobs/${encodeURIComponent(job)}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15 * 60_000),
    }).catch((e: Error) => {
      throw new Error(`O school-api não respondeu (${e.name === "TimeoutError" ? "mais de 15 min" : "ligação falhou"}).`);
    });
    const body = (await res.json().catch(() => null)) as { failed?: number; summary?: string; message?: string } | null;
    if (!res.ok) throw new Error(body?.message ? `school-api: ${body.message}` : `O school-api respondeu ${res.status}.`);
    return { failed: Number(body?.failed ?? 0), summary: String(body?.summary ?? "").slice(0, 500) };
  }
}
