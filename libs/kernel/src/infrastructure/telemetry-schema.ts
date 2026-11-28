/**
 * O esquema da BD de TELEMETRIA (aplicado pelo provisioner, com o URL do dono registado no painel).
 * Só agregados: pedidos por minuto, colégio e área; atividade por utilizador e hora; sinais de vida.
 * Dois utilizadores: INGEST (school-api: só insere) e PANEL (platform-api: lê tudo e insere as suas).
 * Cada versão acrescenta; nunca se altera uma versão já publicada.
 */
/**
 * Os nomes dos dois utilizadores vêm do nome da BD (os utilizadores são do servidor inteiro): duas BDs de
 * telemetria no mesmo servidor (testes, desenvolvimento, produção) nunca trocam as senhas uma da outra.
 */
export function telemetryRoles(database: string) {
  const base = database.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 50);
  return { ingest: `${base}_ingest`, panel: `${base}_panel` };
}

/** Limites (ms) do histograma dos tempos de resposta: ≤100, ≤250, ≤500, ≤1000, ≤2500, >2500. */
export const LATENCY_BOUNDS = [100, 250, 500, 1000, 2500] as const;

export const TELEMETRY_MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
CREATE TABLE IF NOT EXISTS schema_meta (id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1), version integer NOT NULL, applied_at timestamptz NOT NULL DEFAULT now());

-- pedidos: um registo por minuto, serviço, instância, colégio, área e classe de estado (2xx…5xx) — só inserções
CREATE TABLE IF NOT EXISTS request_buckets (
  minute timestamptz NOT NULL,
  service text NOT NULL,
  instance text NOT NULL,
  tenant text,
  area text NOT NULL,
  status_class smallint NOT NULL,
  count integer NOT NULL,
  sum_ms bigint NOT NULL,
  max_ms integer NOT NULL,
  h100 integer NOT NULL DEFAULT 0, h250 integer NOT NULL DEFAULT 0, h500 integer NOT NULL DEFAULT 0,
  h1000 integer NOT NULL DEFAULT 0, h2500 integer NOT NULL DEFAULT 0, hinf integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS request_buckets_minute_idx ON request_buckets (minute);
CREATE INDEX IF NOT EXISTS request_buckets_tenant_idx ON request_buckets (tenant, minute);

-- o mesmo, por dia (o provisioner junta os minutos antigos aqui; guarda-se ~13 meses)
CREATE TABLE IF NOT EXISTS request_daily (
  day date NOT NULL,
  service text NOT NULL,
  tenant text,
  area text NOT NULL,
  status_class smallint NOT NULL,
  count bigint NOT NULL,
  sum_ms bigint NOT NULL,
  max_ms integer NOT NULL,
  h100 bigint NOT NULL DEFAULT 0, h250 bigint NOT NULL DEFAULT 0, h500 bigint NOT NULL DEFAULT 0,
  h1000 bigint NOT NULL DEFAULT 0, h2500 bigint NOT NULL DEFAULT 0, hinf bigint NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS request_daily_day_idx ON request_daily (day);

-- atividade por utilizador (pedidos e erros por hora): quem usa, com que sucesso
CREATE TABLE IF NOT EXISTS user_buckets (
  hour timestamptz NOT NULL,
  tenant text NOT NULL,
  user_kind text NOT NULL,
  user_id uuid NOT NULL,
  user_name text,
  user_role text,
  count integer NOT NULL,
  client_errors integer NOT NULL,
  server_errors integer NOT NULL,
  last_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS user_buckets_tenant_idx ON user_buckets (tenant, hour);

-- sinais de vida de cada instância (de minuto a minuto)
CREATE TABLE IF NOT EXISTS heartbeats (
  at timestamptz NOT NULL,
  service text NOT NULL,
  instance text NOT NULL,
  version text,
  started_at timestamptz NOT NULL,
  rss_mb integer,
  extra jsonb
);
CREATE INDEX IF NOT EXISTS heartbeats_at_idx ON heartbeats (service, at);
`,
  },
  {
    // O2 · utilizadores e crescimento: um retrato por colégio (o school-api conta na BD de cada colégio,
    // uma vez por dia; se houver mais do que um no mesmo dia, vale o último)
    version: 2,
    sql: `
CREATE TABLE IF NOT EXISTS school_snapshots (
  at timestamptz NOT NULL,
  day date NOT NULL,
  tenant text NOT NULL,
  staff_total integer NOT NULL,
  staff_active integer NOT NULL,
  staff_invited integer NOT NULL,
  staff_never_logged integer NOT NULL,
  staff_seen_7d integer NOT NULL,
  staff_seen_30d integer NOT NULL,
  family_total integer NOT NULL,
  family_active integer NOT NULL,
  family_pending integer NOT NULL,
  family_never_logged integer NOT NULL,
  family_seen_7d integer NOT NULL,
  family_seen_30d integer NOT NULL,
  students_total integer NOT NULL,
  students_enrolled integer NOT NULL,
  employees_total integer NOT NULL
);
CREATE INDEX IF NOT EXISTS school_snapshots_day_idx ON school_snapshots (day, tenant);
`,
  },
  {
    // O3 · emails: quantos, de que colégio, de que tipo e o que lhes aconteceu (por hora; nunca o destinatário)
    version: 3,
    sql: `
CREATE TABLE IF NOT EXISTS email_buckets (
  hour timestamptz NOT NULL,
  service text NOT NULL,
  tenant text,
  -- ESSENTIAL (códigos, ativação, recuperação, convites, suporte: seguem sempre) | OTHER (contam para o limite)
  category text NOT NULL,
  tag text NOT NULL,
  -- SENT | BLOCKED (limite do mês sem créditos) | FAILED (o fornecedor recusou)
  outcome text NOT NULL,
  -- enviados que gastaram créditos comprados
  credits integer NOT NULL DEFAULT 0,
  count integer NOT NULL
);
CREATE INDEX IF NOT EXISTS email_buckets_hour_idx ON email_buckets (hour, tenant);
`,
  },
  {
    // O4 · segurança: por minuto e PREFIXO de IP (/24, /48 — nunca o IP), os pedidos e os sinais de ataque
    version: 4,
    sql: `
CREATE TABLE IF NOT EXISTS security_buckets (
  minute timestamptz NOT NULL,
  service text NOT NULL,
  tenant text,
  -- REQUEST (todos os pedidos do prefixo) | AUTH_FAILED | FORBIDDEN | RATE_LIMITED | SERVER_ERROR
  kind text NOT NULL,
  ip_prefix text NOT NULL,
  area text NOT NULL,
  count integer NOT NULL
);
CREATE INDEX IF NOT EXISTS security_buckets_minute_idx ON security_buckets (minute, kind);
`,
  },
];
export const TELEMETRY_SCHEMA_VERSION = TELEMETRY_MIGRATIONS[TELEMETRY_MIGRATIONS.length - 1].version;

/**
 * As permissões dos dois utilizadores (repetidas a cada versão: as tabelas novas ficam abrangidas).
 * Só os dois utilizadores (e o dono) entram; ninguém cria tabelas no esquema público. */
export const telemetryGrants = (database: string) => {
  const { ingest, panel } = telemetryRoles(database);
  const db = `"${database.replace(/"/g, "")}"`;
  return `
REVOKE ALL ON DATABASE ${db} FROM PUBLIC;
GRANT CONNECT ON DATABASE ${db} TO "${ingest}", "${panel}";
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "${ingest}", "${panel}";
GRANT USAGE ON SCHEMA public TO "${ingest}", "${panel}";
GRANT INSERT ON request_buckets, user_buckets, heartbeats, school_snapshots, email_buckets, security_buckets TO "${ingest}";
GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${panel}";
GRANT INSERT ON request_buckets, user_buckets, heartbeats, email_buckets, security_buckets TO "${panel}";
`;
};
