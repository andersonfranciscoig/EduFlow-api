import { existsSync, readFileSync } from "node:fs";
import { PrismaClient as PlatformClient } from ".prisma/platform-client";
import { z } from "zod";
import { parsePostgresUrl } from "../../../libs/kernel/src/domain/postgres-url";
import { readBackupKey } from "../../../libs/kernel/src/infrastructure/backup-crypto";
import { readKeyFile } from "../../../libs/kernel/src/infrastructure/keys";
import { redactSecrets } from "../../../libs/kernel/src/infrastructure/safe-errors";
import { backupStoreFromEnv } from "./backup-store";
import { applyRetention, claimBackup, type MaintenanceContext, runBackup, scheduleAutomaticBackups, tenants } from "./backups";
import { checkBackupAcl } from "./env";
import { openServer } from "./servers";
import { latestBackups, verifyBackup } from "./verify";

/**
 * CÓPIAS DIÁRIAS — uma volta só, sem o ciclo do provisioner (corre no GitHub Actions, de graça):
 *
 *   1. agenda a cópia de cada colégio sem cópia nas últimas 24 h e faz todas as que estão na fila;
 *   2. retenção (30 dias; a mais recente e a última reposta de cada colégio nunca se apagam);
 *   3. teste de reposição da cópia mais recente de cada colégio numa BD temporária LOCAL;
 *   4. sai com erro se alguma cópia ou reposição falhou (o GitHub avisa por email).
 *
 * Não cria BDs de colégios, não aplica migrações e não faz restauros pedidos no painel
 * (isso continua no provisioner). Os logs podem ser públicos: não escrevem nomes de colégios,
 * endereços de servidores nem segredos.
 */
const schema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PROVISIONER_DATABASE_URL: z.string().min(1),
  SERVER_CREDENTIALS_PRIVATE_KEY_FILE: z.string().min(1),
  BACKUP_KEY_FILE: z.string().min(1),
  BACKUP_STORAGE: z.enum(["uploadthing", "local"]).default("local"),
  UPLOADTHING_TOKEN_FILE: z.string().min(1).optional(),
  UPLOADTHING_ACL: z.enum(["private", "public-read"]).default("private"),
  BACKUP_PUBLIC_ENCRYPTED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  BACKUP_LOCAL_DIR: z.string().default("./storage/backups"),
  PG_DUMP_DOCKER_IMAGE: z.string().min(1).optional(),
  /** Servidor DESCARTÁVEL para o teste de reposição (tem de ser local: localhost). */
  VERIFY_DATABASE_URL: z.string().min(1),
  /** Teste de reposição desligado (só para diagnóstico). */
  SKIP_VERIFY: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
});

async function main() {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) throw new Error(`Configuração inválida: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  const env = parsed.data;
  if (env.BACKUP_STORAGE === "uploadthing" && (!env.UPLOADTHING_TOKEN_FILE || !existsSync(env.UPLOADTHING_TOKEN_FILE))) throw new Error("UPLOADTHING_TOKEN_FILE é obrigatório com BACKUP_STORAGE=uploadthing.");
  checkBackupAcl(env);
  const scratch = parsePostgresUrl(env.VERIFY_DATABASE_URL);
  if (!scratch.ok) throw new Error(`VERIFY_DATABASE_URL inválido: ${scratch.error}`);
  if (!scratch.value.isLocal) throw new Error("VERIFY_DATABASE_URL tem de ser um servidor local e descartável (localhost).");

  const platform = new PlatformClient({ datasources: { db: { url: env.PROVISIONER_DATABASE_URL } }, log: ["error"] });
  const serverKey = readKeyFile(env.SERVER_CREDENTIALS_PRIVATE_KEY_FILE);

  // nomes dos colégios → "colégio 1, 2, …" (os logs podem ser públicos)
  const labels = new Map<string, string>();
  const hide = (text: string) => {
    let t = redactSecrets(text);
    for (const [secret, label] of labels) t = t.split(secret).join(label);
    // endereços (servidores, URLs) e identificadores de BD
    return t.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>").replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi, "<servidor>");
  };
  const log = (msg: string) => console.log(`[cópias] ${new Date().toISOString()} ${hide(msg)}`);

  const ctx: MaintenanceContext = {
    platform,
    store: backupStoreFromEnv(env),
    backupKey: readBackupKey(readFileSync(env.BACKUP_KEY_FILE, "utf8")),
    dockerImage: env.PG_DUMP_DOCKER_IMAGE,
    log,
    async resolve(serverId) {
      if (!serverId) throw new Error("Colégio sem servidor atribuído.");
      const { server, url } = await openServer(platform, serverKey, serverId);
      return { kind: server.kind, url };
    },
  };

  let failures = 0;
  try {
    const all = await tenants(platform);
    all.forEach((t, i) => {
      const label = `colégio ${i + 1}`;
      for (const v of [t.slug, t.db_name, t.school_id]) labels.set(v, label);
    });
    log(`${all.length} colégio(s) · armazenamento: ${ctx.store.name}`);

    // 1. cópias
    await platform.$executeRaw`
      UPDATE database_backups SET status = 'FAILED', error = 'Cópia interrompida', completed_at = now()
      WHERE status = 'RUNNING' AND started_at < now() - interval '2 hours'`;
    // 20 h e não 24: o agendamento diário pode disparar uns minutos mais cedo do que na véspera
    await scheduleAutomaticBackups(ctx, 20);
    const started = new Date();
    for (let i = 0; i < all.length * 3 + 5; i++) {
      const job = await claimBackup(platform);
      if (!job) break;
      await runBackup(ctx, job);
    }
    const [done] = await platform.$queryRaw<{ ok: bigint; failed: bigint }[]>`
      SELECT count(*) FILTER (WHERE status = 'DONE') AS ok, count(*) FILTER (WHERE status = 'FAILED') AS failed
      FROM database_backups WHERE started_at >= ${started}`;
    log(`cópias: ${done?.ok ?? 0} feita(s), ${done?.failed ?? 0} falhada(s)`);
    failures += Number(done?.failed ?? 0);

    // colégio sem nenhuma cópia nas últimas 26 h = falha (mesmo que não tenha havido erro)
    const [stale] = await platform.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM tenant_databases td
      WHERE NOT EXISTS (SELECT 1 FROM database_backups b WHERE b.school_id = td.school_id AND b.status = 'DONE' AND b.completed_at > now() - interval '26 hours')`;
    if (Number(stale?.n ?? 0) > 0) {
      log(`✗ ${stale!.n} colégio(s) sem cópia nas últimas 26 h`);
      failures++;
    }

    // 2. retenção
    await applyRetention(ctx);

    // 3. teste de reposição
    if (env.SKIP_VERIFY) log("! teste de reposição desligado (SKIP_VERIFY)");
    else {
      for (const b of await latestBackups(ctx)) {
        const t0 = Date.now();
        const r = await verifyBackup(ctx, scratch.value, b);
        if (r.ok) log(`✓ reposição de ${b.school_id}: ${r.tables} tabelas, ${r.migrations} migrações (${Math.round((Date.now() - t0) / 1000)} s)`);
        else {
          failures++;
          log(`✗ reposição de ${b.school_id}: ${r.error}`);
        }
      }
    }
  } finally {
    await platform.$disconnect();
  }
  if (failures) {
    log(`✗ ${failures} problema(s): ver acima`);
    process.exit(1);
  }
  log("✓ tudo em ordem");
}

main().catch((error) => {
  console.error(`[cópias] ✗ ${redactSecrets(error instanceof Error ? error.message : String(error)).replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")}`);
  process.exit(1);
});
