import assert from "node:assert/strict";
import { createPublicKey, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { JwtService } from "@nestjs/jwt";
import { PlatformApiHarness } from "../support/platform-api";

/** Um servidor falso que faz de school-api e de GitHub (nada sai para a internet). */
const seen: { path: string; auth: string | undefined; body: string }[] = [];
let slow = 0;
let fake: Server;
let api: PlatformApiHarness;
const dir = mkdtempSync(path.join(tmpdir(), "eduflow-jobs-"));
const tokenFile = path.join(dir, "github.token");
const GH_TOKEN = `ghp_teste_${randomUUID()}`;

const read = (req: IncomingMessage) => new Promise<string>((ok) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => ok(b));
});

before(async () => {
  fake = createServer(async (req, res) => {
    const body = await read(req);
    const url = req.url ?? "";
    seen.push({ path: `${req.method} ${url}`, auth: req.headers.authorization, body });
    const json = (status: number, data?: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(data === undefined ? undefined : JSON.stringify(data));
    };
    if (url === "/school/health") return json(200, { status: "ok" });
    if (url === "/school/v1/internal/jobs/SCHOOL_DAILY") return json(200, { failed: 0, summary: "2 colégio(s) percorrido(s) · sem falhas" });
    if (url === "/school/v1/internal/jobs/SCHOOL_SNAPSHOTS") {
      await new Promise((r) => setTimeout(r, slow));
      return json(200, { failed: 1, summary: "1 de 2 colégio(s) com retrato novo · 1 falhado(s)" });
    }
    if (url === "/gh/repos/equipa/EduFlow-api/actions/workflows/backups.yml/dispatches" && req.method === "POST") return json(204);
    if (url.startsWith("/gh/repos/equipa/EduFlow-api/actions/workflows/backups.yml/runs"))
      return json(200, { workflow_runs: [{ id: 7, status: "completed", conclusion: "success", event: "schedule", created_at: "2026-12-27T02:30:00Z", html_url: "https://github.com/equipa/EduFlow-api/actions/runs/7" }] });
    json(404, { message: "Not Found" });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  writeFileSync(tokenFile, `${GH_TOKEN}\n`);
  Object.assign(process.env, { SCHOOL_API_URL: `${base}/school`, GITHUB_API_URL: `${base}/gh`, GITHUB_ACTIONS_REPO: "equipa/EduFlow-api", GITHUB_ACTIONS_TOKEN_FILE: tokenFile });
  api = await PlatformApiHarness.start();
});
after(async () => {
  await api?.stop();
  fake?.close();
  rmSync(dir, { recursive: true, force: true });
  for (const k of ["SCHOOL_API_URL", "GITHUB_API_URL", "GITHUB_ACTIONS_REPO", "GITHUB_ACTIONS_TOKEN_FILE"]) delete process.env[k];
});

type Run = { id: string; status: string; requestedBy: string; summary: string | null; error: string | null };
type Job = { key: string; available: boolean; canRun: boolean; unavailableReason: string | null; runs: Run[]; backups?: Record<string, unknown> & { github: { configured: boolean; runs: unknown[] | null } }; provisioner?: { queue: Record<string, number> } };

test("N3 · correr à mão: permissões, 2FA, uma de cada vez, histórico, school-api assinado e GitHub opcional", async () => {
  const admin = await api.signIn("ADMIN");
  const stale = await api.signIn("ADMIN", 60);
  const viewer = await api.signIn("GESTOR");
  await api.db.client.query(`UPDATE staff_members SET extra_permissions = ARRAY['databases.view'] WHERE id = $1`, [viewer.id]);
  const nobody = await api.signIn("GESTOR");

  const list = async (token: string) => {
    const r = await api.call("GET", "/platform/jobs", { token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.jobs as Job[];
  };
  const job = async (key: string) => (await list(admin.token)).find((j) => j.key === key)!;
  const run = (key: string, token = admin.token) => api.call("POST", `/platform/jobs/${key}/run`, { token });
  const settle = async (key: string) => {
    for (let i = 0; i < 100; i++) {
      const j = await job(key);
      if (j.runs[0] && j.runs[0].status !== "RUNNING") return j.runs[0];
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`${key} não terminou`);
  };

  // quem vê o quê
  const all = await list(admin.token);
  assert.deepEqual(all.map((j) => j.key), ["SUBSCRIPTIONS", "SECURITY_ALERTS", "SCHOOL_DAILY", "SCHOOL_SNAPSHOTS", "BACKUPS", "PROVISIONER"]);
  assert.ok(all.filter((j) => j.key !== "PROVISIONER").every((j) => j.available && j.canRun));
  assert.equal(all.find((j) => j.key === "PROVISIONER")!.canRun, false);
  assert.deepEqual((await list(viewer.token)).map((j) => [j.key, j.canRun]), [["BACKUPS", false], ["PROVISIONER", false]]);
  assert.deepEqual(await list(nobody.token), []);
  const backups = all.find((j) => j.key === "BACKUPS")!.backups!;
  assert.equal(backups.github.configured, true);
  assert.equal(backups.github.runs?.length, 1);
  assert.ok(!JSON.stringify(all).includes(GH_TOKEN), "o token do GitHub nunca sai da API");
  assert.equal(typeof all.find((j) => j.key === "PROVISIONER")!.provisioner!.queue.provisioning, "number");

  // sem permissão de gestão, sem 2FA recente, tarefa desconhecida ou sem botão
  assert.equal((await run("BACKUPS", viewer.token)).body.code, "FORBIDDEN");
  assert.equal((await run("SCHOOL_DAILY", stale.token)).body.code, "MFA_STEP_UP_REQUIRED");
  assert.equal((await run("OUTRA")).status, 404);
  assert.equal((await run("PROVISIONER")).status, 403);

  // tarefas do colégio: pedido assinado (verificado com a chave pública), só para aquela tarefa e quem pediu
  const r1 = await run("SCHOOL_DAILY");
  assert.equal(r1.status, 202, JSON.stringify(r1.body));
  assert.equal(r1.body.status, "RUNNING");
  const done = await settle("SCHOOL_DAILY");
  assert.equal(done.status, "DONE");
  assert.equal(done.summary, "2 colégio(s) percorrido(s) · sem falhas");
  assert.equal(done.requestedBy, "Equipa de Teste");
  const call = seen.find((s) => s.path === "POST /school/v1/internal/jobs/SCHOOL_DAILY")!;
  assert.ok(seen.findIndex((s) => s.path === "GET /school/health") < seen.indexOf(call), "acorda o school-api primeiro");
  const publicKey = createPublicKey(readFileSync(process.env.SUPPORT_TICKET_PRIVATE_KEY_FILE!, "utf8")).export({ type: "spki", format: "pem" }).toString();
  const claims = await new JwtService({ publicKey }).verifyAsync<{ job: string; sub: string; iat: number; exp: number }>(call.auth!.replace("Bearer ", ""), {
    issuer: "eduflow:platform",
    audience: "eduflow:school-jobs",
    algorithms: ["ES256"],
  });
  assert.equal(claims.job, "SCHOOL_DAILY");
  assert.equal(claims.sub, admin.id);
  assert.ok(claims.exp - claims.iat <= 120);

  // uma de cada vez; com falhas parciais fica PARTIAL
  slow = 1500;
  assert.equal((await run("SCHOOL_SNAPSHOTS")).status, 202);
  const again = await run("SCHOOL_SNAPSHOTS");
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "ALREADY_RUNNING");
  assert.equal((await settle("SCHOOL_SNAPSHOTS")).status, "PARTIAL");
  slow = 0;

  // cópias pelo GitHub Actions: pedido no main com o token (que não fica guardado em lado nenhum)
  assert.equal((await run("BACKUPS")).status, 202);
  assert.equal((await settle("BACKUPS")).status, "DONE");
  const dispatch = seen.find((s) => s.path.endsWith("/dispatches"))!;
  assert.equal(dispatch.auth, `Bearer ${GH_TOKEN}`);
  assert.deepEqual(JSON.parse(dispatch.body), { ref: "main" });
  const { rows } = await api.db.client.query(`SELECT * FROM manual_job_runs`);
  assert.ok(!JSON.stringify(rows).includes(GH_TOKEN));

  // as da plataforma correm cá dentro
  assert.equal((await run("SUBSCRIPTIONS")).status, 202);
  const subs = await settle("SUBSCRIPTIONS");
  assert.equal(subs.status, "DONE", JSON.stringify(subs));
  assert.match(subs.summary!, /aviso\(s\) de subscrição/);
  // uma execução antiga sem resposta (a instância reiniciou) não bloqueia: fica "interrompida"
  const old = randomUUID();
  await api.db.client.query(`INSERT INTO manual_job_runs (id, job, status, requested_by_name, started_at) VALUES ($1, 'SECURITY_ALERTS', 'RUNNING', 'Alguém', now() - interval '1 hour')`, [old]);
  assert.equal((await run("SECURITY_ALERTS")).status, 202);
  assert.match((await settle("SECURITY_ALERTS")).summary!, /alerta\(s\) por resolver/);
  const { rows: [interrupted] } = await api.db.client.query(`SELECT status, error FROM manual_job_runs WHERE id = $1`, [old]);
  assert.equal(interrupted.status, "FAILED");
  assert.match(interrupted.error, /Interrompida/);

  // sem token do GitHub: a escolha é das instruções (o botão fica indisponível, o estado continua)
  rmSync(tokenFile);
  const manual = await job("BACKUPS");
  assert.equal(manual.available, false);
  assert.equal(manual.backups!.github.configured, false);
  assert.ok((manual.backups!.manual as unknown[]).length >= 2);
  const refused = await run("BACKUPS");
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "NOT_AVAILABLE");
});
