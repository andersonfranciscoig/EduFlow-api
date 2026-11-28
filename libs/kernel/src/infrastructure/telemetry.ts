import { hostname } from "node:os";
import { LATENCY_BOUNDS } from "./telemetry-schema";

/**
 * TELEMETRIA — cada instância agrega em memória (por minuto, colégio, área e classe de estado; e por
 * utilizador e hora) e escreve de minuto a minuto na BD de telemetria, SÓ com inserções. Sem BD
 * configurada (ou em baixo), descarta sem nunca atrasar nem partir um pedido.
 */
export interface TelemetryExecutor {
  $executeRawUnsafe(sql: string, ...values: unknown[]): Promise<unknown>;
}
export interface RequestSample {
  tenant: string | null;
  area: string;
  status: number;
  ms: number;
  user?: { kind: "STAFF" | "FAMILY"; id: string; name: string | null; role: string | null } | null;
  /** IP do pedido (O4): só se guarda o prefixo (/24 IPv4, /48 IPv6) */
  ip?: string | null;
  /** caminho (O4): distingue as entradas falhadas dos outros 401 */
  path?: string;
}

/** O que a segurança conta (O4). */
export type SecurityKind = "REQUEST" | "AUTH_FAILED" | "FORBIDDEN" | "RATE_LIMITED" | "SERVER_ERROR";
const AUTH_PATH = /\/(auth|sign-in|login|password-reset|email-code)(\/|$|\?)/;

/** O prefixo de um IP (nunca o IP inteiro): 203.0.113.0/24 ou 2001:db8:1::/48. */
export function ipPrefix(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const v4 = ip.replace(/^::ffff:/i, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) return `${v4.split(".").slice(0, 3).join(".")}.0/24`;
  if (!ip.includes(":")) return null;
  // expande o "::" para ficar com os 3 primeiros grupos
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return `${groups.slice(0, 3).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/48`;
}

/** Um email: de que colégio, se é essencial, a etiqueta do envio e o que lhe aconteceu (nunca o destinatário). */
export interface EmailSample {
  tenant: string | null;
  category: "ESSENTIAL" | "OTHER";
  tag: string;
  outcome: "SENT" | "BLOCKED" | "FAILED";
  /** enviado com um crédito comprado (depois do limite do mês) */
  credit?: boolean;
}

interface Bucket {
  count: number;
  sumMs: number;
  maxMs: number;
  h: number[];
}
interface UserBucket {
  name: string | null;
  role: string | null;
  count: number;
  clientErrors: number;
  serverErrors: number;
  lastAt: Date;
}

const floorTo = (d: Date, ms: number) => new Date(Math.floor(d.getTime() / ms) * ms);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** limite de chaves em memória: se a BD estiver em baixo muito tempo, a memória não cresce sem fim */
const MAX_KEYS = 20_000;

/** A área de um pedido, a partir do caminho: /api/v1/documents/requests/… → documents; /api/v1/family/messages/… → family/messages. */
export function areaOf(path: string): string {
  const parts = path.split("?")[0].split("/").filter(Boolean);
  const i = parts[0] === "api" ? 1 : 0;
  const v = parts[i] && /^v\d+$/.test(parts[i]) ? i + 1 : i;
  const a = parts[v] ?? "root";
  const b = parts[v + 1];
  const two = (a === "family" || a === "platform" || a === "public") && b && !UUID.test(b) && !/^\d+$/.test(b);
  return (two ? `${a}/${b}` : a).replace(/[^a-z0-9/_-]/gi, "").slice(0, 60) || "root";
}

export class TelemetryRecorder {
  readonly instance = `${hostname()}-${process.pid}`;
  private readonly startedAt = new Date();
  private requests = new Map<string, Bucket>();
  private users = new Map<string, UserBucket>();
  private emails = new Map<string, { count: number; credits: number }>();
  private security = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private flushing = false;
  private lastWriteAt: Date | null = null;
  private lastError: string | null = null;

  constructor(
    private readonly service: string,
    /** a ligação à BD de telemetria (null = ainda não configurada: os dados não se guardam) */
    private readonly executor: () => Promise<TelemetryExecutor | null>,
    private readonly every = 60_000,
    private readonly version: string | null = process.env.npm_package_version ?? null,
  ) {}

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.every);
    this.timer.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  status() {
    return { instance: this.instance, lastWriteAt: this.lastWriteAt, lastError: this.lastError, pending: this.requests.size };
  }

  record(s: RequestSample, at = new Date()) {
    if (this.requests.size > MAX_KEYS) return;
    const cls = Math.min(5, Math.max(1, Math.floor(s.status / 100)));
    const minute = floorTo(at, 60_000).toISOString();
    const key = `${minute}|${s.tenant ?? ""}|${s.area}|${cls}`;
    const b = this.requests.get(key) ?? { count: 0, sumMs: 0, maxMs: 0, h: [0, 0, 0, 0, 0, 0] };
    const ms = Math.max(0, Math.round(s.ms));
    b.count++;
    b.sumMs += ms;
    b.maxMs = Math.max(b.maxMs, ms);
    const slot = LATENCY_BOUNDS.findIndex((x) => ms <= x);
    b.h[slot === -1 ? LATENCY_BOUNDS.length : slot]++;
    this.requests.set(key, b);
    // O4 · segurança: por prefixo de IP, os pedidos e os sinais (entradas falhadas, recusas, 429, 5xx)
    const prefix = ipPrefix(s.ip);
    if (prefix && this.security.size < MAX_KEYS) {
      const add = (kind: SecurityKind, tenant: string, area: string) => {
        const k = `${minute}|${tenant}|${kind}|${prefix}|${area}`;
        this.security.set(k, (this.security.get(k) ?? 0) + 1);
      };
      add("REQUEST", "", "*");
      if (s.status === 429) add("RATE_LIMITED", s.tenant ?? "", s.area);
      else if (s.status === 401 && AUTH_PATH.test(s.path ?? "")) add("AUTH_FAILED", s.tenant ?? "", s.area);
      else if (s.status === 403) add("FORBIDDEN", s.tenant ?? "", s.area);
      else if (s.status >= 500) add("SERVER_ERROR", s.tenant ?? "", s.area);
    }
    if (s.user && s.tenant && UUID.test(s.user.id)) {
      const hour = floorTo(at, 3_600_000).toISOString();
      const uk = `${hour}|${s.tenant}|${s.user.kind}|${s.user.id}`;
      const u = this.users.get(uk) ?? { name: s.user.name, role: s.user.role, count: 0, clientErrors: 0, serverErrors: 0, lastAt: at };
      u.count++;
      if (cls === 4) u.clientErrors++;
      if (cls === 5) u.serverErrors++;
      u.lastAt = at;
      this.users.set(uk, u);
    }
  }

  recordEmail(s: EmailSample, at = new Date()) {
    if (this.emails.size > MAX_KEYS) return;
    const hour = floorTo(at, 3_600_000).toISOString();
    const tag = s.tag.replace(/[^a-z0-9_-]/gi, "").slice(0, 60) || "outro";
    const key = `${hour}|${s.tenant ?? ""}|${s.category}|${tag}|${s.outcome}`;
    const e = this.emails.get(key) ?? { count: 0, credits: 0 };
    e.count++;
    if (s.credit) e.credits++;
    this.emails.set(key, e);
  }

  /** Escreve o que está em memória (e um sinal de vida). Se falhar, os dados voltam à memória. */
  async flush() {
    if (this.flushing) return;
    this.flushing = true;
    const requests = this.requests;
    const users = this.users;
    const emails = this.emails;
    const security = this.security;
    this.requests = new Map();
    this.users = new Map();
    this.emails = new Map();
    this.security = new Map();
    try {
      const db = await this.executor();
      if (!db) return;
      if (requests.size) {
        const rows = [...requests.entries()].map(([k, b]) => ({ k: k.split("|"), b }));
        await db.$executeRawUnsafe(
          `INSERT INTO request_buckets (minute, service, instance, tenant, area, status_class, count, sum_ms, max_ms, h100, h250, h500, h1000, h2500, hinf)
           SELECT m::timestamptz, $1, $2, nullif(t, ''), a, c, n, s, x, h1, h2, h3, h4, h5, h6
             FROM unnest($3::text[], $4::text[], $5::text[], $6::smallint[], $7::int[], $8::bigint[], $9::int[], $10::int[], $11::int[], $12::int[], $13::int[], $14::int[], $15::int[])
                  AS r(m, t, a, c, n, s, x, h1, h2, h3, h4, h5, h6)`,
          this.service,
          this.instance,
          rows.map((r) => r.k[0]),
          rows.map((r) => r.k[1]),
          rows.map((r) => r.k[2]),
          rows.map((r) => Number(r.k[3])),
          rows.map((r) => r.b.count),
          rows.map((r) => r.b.sumMs),
          rows.map((r) => r.b.maxMs),
          ...[0, 1, 2, 3, 4, 5].map((i) => rows.map((r) => r.b.h[i])),
        );
      }
      if (users.size) {
        const rows = [...users.entries()].map(([k, u]) => ({ k: k.split("|"), u }));
        await db.$executeRawUnsafe(
          `INSERT INTO user_buckets (hour, tenant, user_kind, user_id, user_name, user_role, count, client_errors, server_errors, last_at)
           SELECT h::timestamptz, t, k, i::uuid, n, r, c, ce, se, l::timestamptz
             FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::int[], $8::int[], $9::int[], $10::text[]) AS x(h, t, k, i, n, r, c, ce, se, l)`,
          rows.map((r) => r.k[0]),
          rows.map((r) => r.k[1]),
          rows.map((r) => r.k[2]),
          rows.map((r) => r.k[3]),
          rows.map((r) => r.u.name),
          rows.map((r) => r.u.role),
          rows.map((r) => r.u.count),
          rows.map((r) => r.u.clientErrors),
          rows.map((r) => r.u.serverErrors),
          rows.map((r) => r.u.lastAt.toISOString()),
        );
      }
      await db.$executeRawUnsafe(
        `INSERT INTO heartbeats (at, service, instance, version, started_at, rss_mb) VALUES (now(), $1, $2, $3, $4::timestamptz, $5)`,
        this.service,
        this.instance,
        this.version,
        this.startedAt.toISOString(),
        Math.round(process.memoryUsage().rss / 1024 / 1024),
      );
      this.lastWriteAt = new Date();
      this.lastError = null;
      // emails à parte: uma BD de telemetria ainda sem a tabela (esquema antigo) não trava o resto
      if (emails.size) {
        const rows = [...emails.entries()].map(([k, e]) => ({ k: k.split("|"), e }));
        await db
          .$executeRawUnsafe(
            `INSERT INTO email_buckets (hour, service, tenant, category, tag, outcome, credits, count)
             SELECT h::timestamptz, $1, nullif(t, ''), c, g, o, cr, n FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::int[], $8::int[]) AS x(h, t, c, g, o, cr, n)`,
            this.service,
            rows.map((r) => r.k[0]),
            rows.map((r) => r.k[1]),
            rows.map((r) => r.k[2]),
            rows.map((r) => r.k[3]),
            rows.map((r) => r.k[4]),
            rows.map((r) => r.e.credits),
            rows.map((r) => r.e.count),
          )
          .catch(() => {
            for (const [k, e] of emails) if (!this.emails.has(k) && this.emails.size < MAX_KEYS) this.emails.set(k, e);
          });
      }
      // segurança à parte (esquema antigo sem a tabela não trava o resto)
      if (security.size) {
        const rows = [...security.entries()].map(([k, n]) => ({ k: k.split("|"), n }));
        await db
          .$executeRawUnsafe(
            `INSERT INTO security_buckets (minute, service, tenant, kind, ip_prefix, area, count)
             SELECT m::timestamptz, $1, nullif(t, ''), k, p, a, n FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::int[]) AS x(m, t, k, p, a, n)`,
            this.service,
            rows.map((r) => r.k[0]),
            rows.map((r) => r.k[1]),
            rows.map((r) => r.k[2]),
            rows.map((r) => r.k[3]),
            rows.map((r) => r.k[4]),
            rows.map((r) => r.n),
          )
          .catch(() => {
            for (const [k, n] of security) if (!this.security.has(k) && this.security.size < MAX_KEYS) this.security.set(k, n);
          });
      }
    } catch (e) {
      for (const [k, v] of emails) if (!this.emails.has(k) && this.emails.size < MAX_KEYS) this.emails.set(k, v);
      for (const [k, v] of security) if (!this.security.has(k) && this.security.size < MAX_KEYS) this.security.set(k, v);
      this.lastError = String((e as Error).message ?? e).slice(0, 300);
      // devolve à memória (somando ao que chegou entretanto), até ao limite
      for (const [k, b] of requests) {
        if (this.requests.size > MAX_KEYS) break;
        const cur = this.requests.get(k);
        if (!cur) this.requests.set(k, b);
        else {
          cur.count += b.count;
          cur.sumMs += b.sumMs;
          cur.maxMs = Math.max(cur.maxMs, b.maxMs);
          cur.h = cur.h.map((v, i) => v + b.h[i]);
        }
      }
      for (const [k, u] of users) if (!this.users.has(k) && this.users.size < MAX_KEYS) this.users.set(k, u);
    } finally {
      this.flushing = false;
    }
  }
}
