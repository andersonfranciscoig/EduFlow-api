import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { PlatformApiHarness } from "../support/platform-api";

let api: PlatformApiHarness;
before(async () => {
  api = await PlatformApiHarness.start();
});
after(() => api?.stop());

type Item = { id: string; kind: string; category: string; title: string; link: string; read: boolean };

test("N2 · notificações da equipa: geradas do estado da plataforma, por permissões, sem repetir, com filtros e lidas", async () => {
  const q = (sql: string, args: unknown[] = []) => api.db.client.query(sql, args);
  const admin = await api.signIn("ADMIN");
  const nobody = await api.signIn("GESTOR");
  const billing = await api.signIn("GESTOR");
  await q(`UPDATE staff_members SET extra_permissions = ARRAY['billing.view','billing.manage'] WHERE id = $1`, [billing.id]);

  // o estado: um pedido de adesão, um alerta aberto, um pedido da lista de espera e uma BD que falhou
  const pending = await api.addSchool("colegio-novo", "5000000101");
  await q(`UPDATE schools SET status = 'PENDING_REVIEW' WHERE id = $1`, [pending]);
  const active = await api.addSchool("colegio-ativo", "5000000102");
  await q(`INSERT INTO security_alerts (id, kind, severity, title, dedupe_key) VALUES ($1, 'BRUTE_FORCE', 'CRITICAL', 'Força bruta no login', 'bf:1')`, [randomUUID()]);
  await q(`INSERT INTO payment_integration_requests (school_id, method, requested_by_name) VALUES ($1, 'EXPRESS', 'Diretora')`, [active]);
  await q(`INSERT INTO tenant_provisioning_jobs (id, school_id, slug, school_name, status, attempts, last_error, updated_at) VALUES ($1, $2, 'colegio-ativo', 'Colégio colegio-ativo', 'FAILED', 3, 'senha=segredo', now())`, [randomUUID(), active]);

  const inbox = async (token: string, qs = "") => {
    const r = await api.call("GET", `/platform/notifications${qs}`, { token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body as { unread: number; filter: { category: string | null; kind: string | null; unread: boolean }; filters: { value: string; unread: number; kinds: { value: string }[] }[]; items: Item[] };
  };

  assert.equal((await api.call("GET", "/platform/notifications")).status, 401);

  // o administrador recebe tudo
  const all = await inbox(admin.token);
  const kinds = new Set(all.items.map((i) => i.kind));
  for (const k of ["SCHOOL_REQUEST", "SECURITY_ALERTS", "PAYMENT_METHODS", "PROVISIONING", "STAFF"]) assert.ok(kinds.has(k), `admin recebe ${k}`);
  assert.equal(all.unread, all.items.length);
  const prov = all.items.find((i) => i.kind === "PROVISIONING")!;
  assert.equal(prov.link, `/painel/colegios/${active}`);
  assert.ok(!JSON.stringify(all).includes("segredo"), "o erro do provisioner não vai na notificação");
  assert.ok(all.items.some((i) => i.title === "Alerta crítico: Força bruta no login"));
  assert.deepEqual(
    all.filters.map((f) => f.value),
    ["COLEGIOS", "FATURACAO", "INFRA", "SEGURANCA", "EQUIPA"],
  );

  // sem repetir: abrir outra vez não cria novas
  assert.equal((await inbox(admin.token)).items.length, all.items.length);

  // um gestor sem permissões não recebe nada; um de faturação só a lista de espera
  assert.equal((await inbox(nobody.token)).items.length, 0);
  assert.deepEqual((await api.call("GET", "/platform/notifications/unread", { token: nobody.token })).body, { unread: 0 });
  const fin = await inbox(billing.token);
  assert.deepEqual([...new Set(fin.items.map((i) => i.kind))], ["PAYMENT_METHODS"]);
  // pedir um tipo que não tem: volta à sua caixa
  const other = await inbox(billing.token, "?tipo=SECURITY_ALERTS");
  assert.equal(other.filter.kind, null);
  assert.deepEqual([...new Set(other.items.map((i) => i.kind))], ["PAYMENT_METHODS"]);

  // filtros
  const infra = await inbox(admin.token, "?categoria=INFRA");
  assert.equal(infra.filter.category, "INFRA");
  assert.deepEqual([...new Set(infra.items.map((i) => i.kind))], ["PROVISIONING"]);
  const sec = await inbox(admin.token, "?tipo=SECURITY_ALERTS");
  assert.equal(sec.filter.category, "SEGURANCA");
  assert.equal(sec.items.length, 1);

  // marcar como lidas: a indicada e depois todas (só as da própria pessoa)
  const r1 = await api.call("POST", "/platform/notifications/read", { token: admin.token, body: { ids: [sec.items[0].id] } });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.equal(r1.body.marked, 1);
  assert.equal(r1.body.unread, all.unread - 1);
  assert.ok(!(await inbox(admin.token, "?porLer=1")).items.some((i) => i.id === sec.items[0].id));
  assert.equal((await api.call("POST", "/platform/notifications/read", { token: billing.token, body: { ids: [prov.id] } })).body.marked, 0);
  assert.equal((await api.call("POST", "/platform/notifications/read", { token: admin.token, body: { ids: ["x"] } })).status >= 400, true);
  const r2 = await api.call("POST", "/platform/notifications/read", { token: admin.token, body: {} });
  assert.equal(r2.body.unread, 0);
  assert.equal((await inbox(billing.token)).unread, fin.unread, "os outros continuam com as suas por ler");

  // um assunto novo chega; um que já chegou não volta mesmo depois de lido
  await q(`INSERT INTO security_alerts (id, kind, severity, title, dedupe_key) VALUES ($1, 'TRAFFIC_SPIKE', 'WARNING', 'Pico de tráfego', 'ts:1')`, [randomUUID()]);
  const after2 = await inbox(admin.token, "?porLer=1");
  assert.deepEqual(after2.items.map((i) => i.title), ["Aviso: Pico de tráfego"]);
});
