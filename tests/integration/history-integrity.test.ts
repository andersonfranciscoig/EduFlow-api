import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { Client } from "pg";
import { applyMigrations, createDatabase, type TestDatabase } from "../support/db";

/**
 * A migração do contexto fiscal só acrescenta: um colégio com pagamentos, documentos e notas fica com
 * exatamente as mesmas tabelas, regras e linhas que tinha.
 */
const FISCAL = "0059_fiscal_context";
const INTEGRITY = "0060_finance_integrity";
const ACTIVITIES = "0061_activities_marks_deadline";
let db: TestDatabase;
before(async () => {
  db = await createDatabase("tenant", { before: FISCAL });
});
after(() => db?.drop());

/** Colunas, restrições, índices e triggers de todas as tabelas (menos as fiscais). */
async function structure(c: Client) {
  const { rows } = await c.query(`
    SELECT 'coluna' AS k, table_name AS t, column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '') AS d FROM information_schema.columns WHERE table_schema = 'public'
    UNION ALL SELECT 'regra', conrelid::regclass::text, conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conrelid <> 0
    UNION ALL SELECT 'índice', tablename, indexdef FROM pg_indexes WHERE schemaname = 'public'
    UNION ALL SELECT 'trigger', tgrelid::regclass::text, pg_get_triggerdef(oid) || ' ' || tgenabled::text FROM pg_trigger WHERE NOT tgisinternal
    ORDER BY 1, 2, 3`);
  return rows.filter((r) => !String(r.t).startsWith("fiscal_"));
}
/** Uma impressão digital das linhas de cada tabela. */
async function contents(c: Client) {
  const { rows } = await c.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT LIKE 'fiscal\\_%' ORDER BY 1");
  const out: Record<string, string> = {};
  for (const { tablename } of rows) {
    const r = await c.query(`SELECT count(*) || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY x::text)), '-') AS h FROM "${tablename}" x`);
    out[tablename] = r.rows[0].h;
  }
  return out;
}

test("a migração fiscal não altera nem apaga nada do que existe", async () => {
  const c = db.client;
  const [account, year, application, charge, payment] = Array.from({ length: 5 }, () => randomUUID());
  await c.query("INSERT INTO family_accounts (id, email, full_name, password_hash, created_at, updated_at) VALUES ($1, 'f@exemplo.ao', 'Família', 'x', now(), now())", [account]);
  await c.query("INSERT INTO academic_years (id, name, starts_on, ends_on, created_at, updated_at) VALUES ($1, '2026/2027', '2026-09-01', '2027-07-31', now(), now())", [year]);
  await c.query("INSERT INTO applications (id, account_id, process_type, form_version, created_at, updated_at) VALUES ($1, $2, 'NOVA', 1, now(), now())", [application, account]);
  await c.query("INSERT INTO charges (id, kind, label, amount, academic_year_id, application_id, status, paid_at, created_at, updated_at) VALUES ($1, 'OUTRA', 'Taxa', 5000, $2, $3, 'PAID', now(), now(), now())", [charge, year, application]);
  await c.query(
    `INSERT INTO payments (id, account_id, payer_name, method, bank_name, bank_iban, transaction_number, paid_on, total, proof_name, proof_mime_type, proof_size, proof_sha256, proof_storage_key, status, created_by_kind, created_by_id, submitted_at, due_at)
     VALUES ($1, $2, 'Família', 'DEPOSITO', 'Banco', 'AO-TESTE', 'TX-1', '2026-10-01', 5000, 'c.pdf', 'application/pdf', 10, 'abc', 'chave', 'VALIDATED', 'FAMILY', $2, now(), now())`,
    [payment, account],
  );
  await c.query("INSERT INTO payment_items (payment_id, charge_id, label, amount) VALUES ($1, $2, 'Taxa', 5000)", [payment, charge]);
  await c.query("INSERT INTO school_activity (id, type, subject_id, details, occurred_at) VALUES (gen_random_uuid(), 'PAYMENT_VALIDATED', $1, '{}', now())", [payment]);

  const before = { structure: await structure(c), contents: await contents(c) };
  assert.ok(before.contents.payments.startsWith("1:"));
  await applyMigrations(db, "tenant", { from: FISCAL, before: INTEGRITY });
  assert.deepEqual(await contents(c), before.contents);
  assert.deepEqual(await structure(c), before.structure);
});

test("a migração de integridade financeira só acrescenta proteções: as linhas que existem ficam iguais", async () => {
  const c = db.client;
  const before = { structure: await structure(c), contents: await contents(c) };
  await applyMigrations(db, "tenant", { from: INTEGRITY, before: ACTIVITIES });
  const after = await contents(c);
  assert.equal(after.payment_events, "0:-", "não inventa eventos para pagamentos antigos");
  delete after.payment_events;
  assert.deepEqual(after, before.contents);
  // o que já existia continua lá (só se acrescentam triggers e a tabela nova)
  const now = (await structure(c)).map((r) => JSON.stringify(r));
  for (const r of before.structure) assert.ok(now.includes(JSON.stringify(r)), `desapareceu: ${JSON.stringify(r)}`);
});

test("a migração das atividades e do prazo das notas só acrescenta: o que existe fica igual", async () => {
  const c = db.client;
  const before = { structure: await structure(c), contents: await contents(c) };
  await applyMigrations(db, "tenant", { from: ACTIVITIES });
  const after = await contents(c);
  for (const t of ["marks_deadline_requests", "teacher_activities"]) {
    assert.equal(after[t], "0:-", `${t} começa vazia`);
    delete after[t];
  }
  assert.deepEqual(after, before.contents);
  const now = (await structure(c)).map((r) => JSON.stringify(r));
  for (const r of before.structure) assert.ok(now.includes(JSON.stringify(r)), `desapareceu: ${JSON.stringify(r)}`);
  // a única coluna nova numa tabela que já existia: o prazo da época (vazio = sem prazo)
  const { rows } = await c.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'exam_seasons' AND column_name = 'marks_due_on' AND is_nullable = 'YES'");
  assert.equal(rows[0].n, 1);
});

test("os históricos protegidos de documentos e notas continuam com os seus triggers ativos", async () => {
  const { rows } = await db.client.query("SELECT DISTINCT tgrelid::regclass::text AS t FROM pg_trigger WHERE NOT tgisinternal AND tgenabled = 'O' AND tgrelid::regclass::text NOT LIKE 'fiscal%'");
  const tables = rows.map((r) => r.t as string);
  for (const t of ["document_request_events", "document_templates"]) assert.ok(tables.includes(t), `${t} sem proteção`);
  assert.ok(tables.some((t) => t.startsWith("grading_")), "notas sem proteção");
});
