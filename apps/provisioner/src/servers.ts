import type { PrismaClient as PlatformClient } from ".prisma/platform-client";
import { parsePostgresUrl, type PostgresUrl } from "../../../libs/kernel/src/domain/postgres-url";
import { openSealed } from "../../../libs/kernel/src/infrastructure/keys";
import type { ServerKind } from "./health-check";

export interface ServerRow {
  id: string;
  kind: ServerKind;
  status: "ACTIVE" | "DISABLED";
}

/** Lê o servidor (só colunas autorizadas) e abre o URL selado com a chave privada do provisioner. */
export async function openServer(platform: PlatformClient, serverPrivateKey: string, id: string): Promise<{ server: ServerRow; url: PostgresUrl }> {
  const rows = await platform.$queryRaw<(ServerRow & { url_ciphertext: string | null })[]>`
    SELECT s.id, s.kind::text AS kind, s.status::text AS status, sec.url_ciphertext
    FROM database_servers s LEFT JOIN database_server_secrets sec ON sec.server_id = s.id
    WHERE s.id = ${id}::uuid`;
  const row = rows[0];
  if (!row) throw new Error("Servidor não encontrado.");
  if (!row.url_ciphertext) throw new Error("O servidor não tem URL de ligação.");
  const parsed = parsePostgresUrl(openSealed(serverPrivateKey, row.url_ciphertext), { requireDatabase: row.kind === "DEDICATED_DATABASE" });
  if (!parsed.ok) throw new Error(parsed.error);
  return { server: { id: row.id, kind: row.kind, status: row.status }, url: parsed.value };
}
