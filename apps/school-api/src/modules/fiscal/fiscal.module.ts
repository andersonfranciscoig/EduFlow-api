import { existsSync } from "node:fs";
import { Logger, Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { readKeyFile } from "../../../../../libs/kernel/src/infrastructure/keys";
import { systemClock, uuidGenerator } from "../../../../../libs/kernel/src/infrastructure/system";
import type { Env } from "../../config/env";
import { IdentityModule } from "../identity/identity.module";
import { FiscalContext } from "./application/FiscalContext";
import { FiscalVault } from "./infrastructure/fiscal-vault";
import { FiscalEmissionController } from "./presentation/fiscal-emission.controller";
import { FiscalController } from "./presentation/fiscal.controller";

/**
 * Contexto "Fiscal" (na BD de cada colégio): emitente, estabelecimentos, dados fiscais de quem paga e
 * credenciais seladas. Preparação para a facturação electrónica; não emite nem contacta a AGT.
 */
@Module({
  imports: [IdentityModule],
  controllers: [FiscalController, FiscalEmissionController],
  providers: [
    {
      provide: FiscalContext,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => {
        // sem a chave o serviço arranca na mesma: só não se guardam credenciais
        const file = config.get("FISCAL_CREDENTIALS_PRIVATE_KEY_FILE", { infer: true });
        const vault = new FiscalVault(file && existsSync(file) ? readKeyFile(file) : null);
        if (!vault.ready) new Logger("FiscalModule").log("cofre das credenciais fiscais por configurar");
        return new FiscalContext(vault, uuidGenerator, systemClock);
      },
    },
  ],
})
export class FiscalModule {}
