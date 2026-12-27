import { randomBytes } from "node:crypto";
import type { PostgresUrl } from "../../../libs/kernel/src/domain/postgres-url";
import { decryptBackup, sha256 } from "../../../libs/kernel/src/infrastructure/backup-crypto";
import type { MaintenanceContext } from "./backups";
import { pgClient } from "./pg-target";
import { pgRestore, pgRestoreList } from "./pg-dump";

export interface VerifyResult {
  ok: boolean;
  tables: number;
  migrations: number;
  error: string | null;
}

/**
 * Teste de reposição de UMA cópia, longe da produção: descarrega, confere o sha256, decifra e
 * repõe numa BD temporária de um servidor descartável (`scratch`). Confirma que é do colégio
 * certo, conta tabelas e migrações e apaga a BD temporária. Regista o resultado na cópia.
 * Nunca toca na BD do colégio.
 */
export async function verifyBackup(
  ctx: MaintenanceContext,
  scratch: PostgresUrl,
  backup: { id: string; school_id: string; storage_key: string; sha256: string },
  prefix = "eduflow_verify_",
): Promise<VerifyResult> {
  if (!/^[a-z_]+$/.test(prefix)) throw new Error("Prefixo inválido.");
  const name = `${prefix}${randomBytes(6).toString("hex")}`;
  const admin = pgClient(scratch);
  let created = false;
  try {
    const sealed = await ctx.store.download(backup.storage_key);
    if (sha256(sealed) !== backup.sha256) throw new Error("A cópia está corrompida (sha256 não confere).");
    const dump = decryptBackup(sealed, ctx.backupKey);
    const toc = await pgRestoreList(dump, ctx.dockerImage);
    if (!/TABLE DATA public tenant_info /.test(toc)) throw new Error("A cópia não parece ser de uma base de dados de colégio.");

    await admin.connect();
    await admin.query(`CREATE DATABASE "${name}"`);
    created = true;
    await pgRestore({ url: scratch, database: name, dockerImage: ctx.dockerImage, dump });

    const db = pgClient(scratch, name);
    await db.connect();
    let tables: number;
    let migrations: number;
    try {
      const owner = (await db.query<{ school: string }>(`SELECT school_id::text AS school FROM public.tenant_info WHERE id = 1`)).rows[0];
      if (owner?.school !== backup.school_id) throw new Error("A cópia reposta não pertence a este colégio.");
      tables = Number((await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM pg_tables WHERE schemaname = 'public'`)).rows[0]!.n);
      migrations = Number((await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM "_tenant_migrations"`)).rows[0]!.n);
      if (tables < 10 || migrations < 1) throw new Error(`A cópia reposta está incompleta (${tables} tabelas, ${migrations} migrações).`);
    } finally {
      await db.end().catch(() => undefined);
    }
    await ctx.platform.$executeRaw`UPDATE database_backups SET verified_at = now(), verify_error = NULL WHERE id = ${backup.id}::uuid`;
    return { ok: true, tables, migrations, error: null };
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    await ctx.platform.$executeRaw`UPDATE database_backups SET verify_error = ${message} WHERE id = ${backup.id}::uuid`.catch(() => undefined);
    return { ok: false, tables: 0, migrations: 0, error: message };
  } finally {
    if (created) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
}

/** A cópia mais recente (concluída) de cada colégio. */
export async function latestBackups(ctx: MaintenanceContext) {
  return ctx.platform.$queryRaw<{ id: string; school_id: string; storage_key: string; sha256: string }[]>`
    SELECT DISTINCT ON (school_id) id::text, school_id::text, storage_key, sha256
    FROM database_backups
    WHERE status = 'DONE' AND storage_key IS NOT NULL AND sha256 IS NOT NULL
    ORDER BY school_id, completed_at DESC`;
}
