import { Injectable, Logger, Module, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { NextFunction, Request, Response } from "express";
import { PrismaClient as TenantClient } from ".prisma/tenant-client";
import { openSealed, readKeyFile } from "../../../../libs/kernel/src/infrastructure/keys";
import { areaOf, TelemetryRecorder } from "../../../../libs/kernel/src/infrastructure/telemetry";
import type { Env } from "../config/env";
import type { TenantRequest } from "../tenancy/tenant-context";
import { TenantDirectory } from "../tenancy/tenant-directory";

type Traced = TenantRequest & { schoolUser?: { id: string; fullName?: string | null; role?: string | null }; family?: { account: { id: string; fullName: string; kind: string } } };
/** de quanto em quanto tempo se volta a ler o URL selado (mudou no painel, esquema novo, senha nova) */
/** de quanto em quanto tempo se relê o estado da BD de telemetria (o URL muda ao voltar a preparar) */
const RECHECK_MS = Number(process.env.TELEMETRY_RECHECK_MS ?? 60_000);

/**
 * TELEMETRIA do school-api: cada pedido conta (colégio, área, estado, tempo e quem o fez) e vai de minuto a
 * minuto para a BD de telemetria registada no painel da equipa — com um utilizador que SÓ insere, cujo URL
 * chega selado pelo diretório (só este serviço o abre). Sem telemetria configurada, não faz nada.
 */
@Injectable()
export class SchoolTelemetry implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger("Telemetry");
  readonly recorder: TelemetryRecorder;
  private readonly privateKey: string;
  private client: TenantClient | null = null;
  private url: string | null = null;
  private checkedAt = 0;

  constructor(
    config: ConfigService<Env, true>,
    private readonly directory: TenantDirectory,
  ) {
    this.privateKey = readKeyFile(config.get("TENANT_CREDENTIALS_PRIVATE_KEY_FILE", { infer: true }));
    this.recorder = new TelemetryRecorder("school-api", () => this.executor(), Number(process.env.TELEMETRY_FLUSH_MS ?? 60_000));
  }

  onApplicationBootstrap() {
    this.recorder.start();
  }
  async onModuleDestroy() {
    this.recorder.stop();
    await this.recorder.flush();
    await this.client?.$disconnect().catch(() => undefined);
  }

  private async executor() {
    if (Date.now() - this.checkedAt > RECHECK_MS || !this.client) {
      this.checkedAt = Date.now();
      try {
        const [row] = await this.directory.platform.$queryRaw<{ status: string; ingest_url_sealed: string | null }[]>`SELECT status, ingest_url_sealed FROM telemetry_store WHERE id = 1`;
        const url = row?.status === "READY" && row.ingest_url_sealed ? openSealed(this.privateKey, row.ingest_url_sealed) : null;
        if (url !== this.url) {
          await this.client?.$disconnect().catch(() => undefined);
          this.client = url ? new TenantClient({ datasources: { db: { url } }, log: ["error"] }) : null;
          this.url = url;
          this.logger.log(url ? "telemetria ligada" : "telemetria por configurar (painel da equipa → Monitorização)");
        }
      } catch {
        // BD da plataforma sem a migração da telemetria, ou em baixo: tenta no minuto seguinte
        return this.client;
      }
    }
    return this.client;
  }

  /** Middleware: conta o pedido quando a resposta termina (nunca o atrasa). */
  readonly middleware = (req: Request, res: Response, next: NextFunction) => {
    const start = process.hrtime.bigint();
    res.on("finish", () => {
      const path = req.originalUrl || req.url;
      if (/^\/api\/(health|docs)/.test(path)) return;
      const r = req as Traced;
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      const user = r.schoolUser
        ? { kind: "STAFF" as const, id: r.schoolUser.id, name: r.schoolUser.fullName ?? null, role: r.schoolUser.role ?? null }
        : r.family
          ? { kind: "FAMILY" as const, id: r.family.account.id, name: r.family.account.fullName, role: r.family.account.kind }
          : null;
      this.recorder.record({ tenant: r.tenant?.entry.slug ?? null, area: areaOf(path), status: res.statusCode, ms, user });
    });
    next();
  };
}

@Module({ providers: [SchoolTelemetry], exports: [SchoolTelemetry] })
export class SchoolTelemetryModule {}
