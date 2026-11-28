import { existsSync } from "node:fs";
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { NextFunction, Request, Response } from "express";
import { PrismaClient } from ".prisma/platform-client";
import { openSealed, readKeyFile } from "../../../../../../../libs/kernel/src/infrastructure/keys";
import { areaOf, TelemetryRecorder } from "../../../../../../../libs/kernel/src/infrastructure/telemetry";
import type { Env } from "../../../../config/env";
import { PlatformPrismaService } from "../../infrastructure/platform-prisma.service";
import { platformMailHook } from "../../verification/infrastructure/platform-mail";

/** de quanto em quanto tempo se relê o estado da BD de telemetria (o URL muda ao voltar a preparar) */
const RECHECK_MS = Number(process.env.TELEMETRY_RECHECK_MS ?? 60_000);

/**
 * A ligação do painel à BD de telemetria: o URL de leitura chega SELADO pelo provisioner e só este serviço
 * o abre (chave telemetry-panel). Também conta os pedidos do próprio platform-api. Sem telemetria
 * configurada (ou sem a chave), `client()` devolve null e o painel mostra o aviso.
 */
@Injectable()
export class PlatformTelemetry implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger("Telemetry");
  readonly recorder: TelemetryRecorder;
  private readonly privateKey: string | null;
  private db: PrismaClient | null = null;
  private url: string | null = null;
  private checkedAt = 0;

  constructor(
    config: ConfigService<Env, true>,
    private readonly platform: PlatformPrismaService,
  ) {
    const file = config.get("TELEMETRY_PANEL_PRIVATE_KEY_FILE", { infer: true });
    this.privateKey = file && existsSync(file) ? readKeyFile(file) : null;
    this.recorder = new TelemetryRecorder("platform-api", () => this.client(), Number(process.env.TELEMETRY_FLUSH_MS ?? 60_000));
    // os emails da própria plataforma (sem colégio; nunca limitados)
    platformMailHook.onSend = (m, outcome) =>
      this.recorder.recordEmail({ tenant: null, category: "ESSENTIAL", tag: m.tags?.find((t) => !t.startsWith("eduflow-")) ?? "outro", outcome });
  }

  get keyReady() {
    return !!this.privateKey;
  }

  onApplicationBootstrap() {
    this.recorder.start();
  }
  async onModuleDestroy() {
    this.recorder.stop();
    await this.recorder.flush();
    await this.db?.$disconnect().catch(() => undefined);
  }

  /** A BD de telemetria (utilizador do painel), ou null se ainda não está pronta. `fresh` volta a ler o URL já. */
  async client(fresh = false): Promise<PrismaClient | null> {
    if (!this.privateKey) return null;
    if (fresh || !this.db || Date.now() - this.checkedAt > RECHECK_MS) {
      this.checkedAt = Date.now();
      try {
        const [row] = await this.platform.$queryRaw<{ status: string; panel_url_sealed: string | null }[]>`SELECT status, panel_url_sealed FROM telemetry_store WHERE id = 1`;
        const url = row?.status === "READY" && row.panel_url_sealed ? openSealed(this.privateKey, row.panel_url_sealed) : null;
        if (url !== this.url) {
          await this.db?.$disconnect().catch(() => undefined);
          this.db = url ? new PrismaClient({ datasources: { db: { url } }, log: ["error"] }) : null;
          this.url = url;
          if (url) this.logger.log("telemetria ligada");
        }
      } catch {
        return this.db;
      }
    }
    return this.db;
  }

  /** Middleware: conta os pedidos do próprio platform-api (sem colégio). */
  readonly middleware = (req: Request, res: Response, next: NextFunction) => {
    const start = process.hrtime.bigint();
    res.on("finish", () => {
      const path = req.originalUrl || req.url;
      if (/^\/api\/(health|docs)/.test(path)) return;
      this.recorder.record({ tenant: null, area: areaOf(path), status: res.statusCode, ms: Number(process.hrtime.bigint() - start) / 1e6, user: null, ip: req.ip ?? null, path });
    });
    next();
  };
}
