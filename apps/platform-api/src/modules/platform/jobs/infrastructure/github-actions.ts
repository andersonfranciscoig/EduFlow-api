import { existsSync, readFileSync } from "node:fs";

export interface WorkflowRun {
  id: number;
  status: string;
  conclusion: string | null;
  event: string;
  createdAt: string;
  url: string;
}

const HINTS: Record<number, string> = {
  401: "o token do GitHub é inválido ou expirou",
  403: "o token do GitHub não tem a permissão «Actions: Read and write» neste repositório",
  404: "o repositório ou o workflow não existem (o backups.yml tem de estar no main)",
  422: "o workflow não aceita execuções à mão (falta workflow_dispatch)",
};

/**
 * GitHub Actions (N3): disparar o workflow das cópias e ler as últimas execuções. OPCIONAL — sem token
 * (GITHUB_ACTIONS_TOKEN_FILE) o painel mostra só o estado e as instruções. O token nunca sai daqui:
 * não vai para a BD, para as respostas nem para os registos.
 */
export class GithubActions {
  constructor(
    private readonly o: { tokenFile?: string; repo: string; workflow: string; apiUrl: string },
  ) {}

  get repo() {
    return this.o.repo;
  }
  get workflow() {
    return this.o.workflow;
  }
  /** a página do workflow (para correr à mão no site do GitHub) */
  get pageUrl() {
    return `https://github.com/${this.o.repo}/actions/workflows/${this.o.workflow}`;
  }

  private token(): string | null {
    if (!this.o.tokenFile || !existsSync(this.o.tokenFile)) return null;
    const t = readFileSync(this.o.tokenFile, "utf8").trim();
    return t || null;
  }

  get configured() {
    return this.token() !== null;
  }

  private async call(path: string, init: RequestInit = {}) {
    const token = this.token();
    if (!token) throw new Error("Sem token do GitHub configurado.");
    const res = await fetch(`${this.o.apiUrl}/repos/${this.o.repo}/actions/workflows/${encodeURIComponent(this.o.workflow)}${path}`, {
      ...init,
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "eduflow-platform", Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}) },
      signal: AbortSignal.timeout(15_000),
    }).catch((e: Error) => {
      throw new Error(`GitHub: ${e.name === "TimeoutError" ? "sem resposta" : "ligação falhou"}.`);
    });
    if (!res.ok) throw new Error(`GitHub respondeu ${res.status}${HINTS[res.status] ? `: ${HINTS[res.status]}` : ""}.`);
    return res;
  }

  /** Pede uma execução do workflow no main (o GitHub responde 204: a execução aparece segundos depois). */
  async dispatch() {
    await this.call("/dispatches", { method: "POST", body: JSON.stringify({ ref: "main" }) });
  }

  async runs(limit = 5): Promise<WorkflowRun[]> {
    const res = await this.call(`/runs?per_page=${limit}&branch=main`);
    const body = (await res.json()) as { workflow_runs?: { id: number; status: string; conclusion: string | null; event: string; created_at: string; html_url: string }[] };
    return (body.workflow_runs ?? []).slice(0, limit).map((r) => ({ id: r.id, status: r.status, conclusion: r.conclusion, event: r.event, createdAt: r.created_at, url: r.html_url }));
  }
}
