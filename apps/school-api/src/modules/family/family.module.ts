import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtModule, JwtService } from "@nestjs/jwt";
import { BcryptPasswordHasher } from "../../../../../libs/kernel/src/infrastructure/BcryptPasswordHasher";
import { readKeyFile } from "../../../../../libs/kernel/src/infrastructure/keys";
import type { Mailer } from "../../../../../libs/kernel/src/infrastructure/mail";
import { SCHOOL_MAILER } from "../../mail/mail.module";
import { systemClock, uuidGenerator } from "../../../../../libs/kernel/src/infrastructure/system";
import type { Env } from "../../config/env";
import { FamilyAuth } from "./application/FamilyAuth";
import { FamilyHome } from "./application/FamilyHome";
import { LinkedProfiles } from "./application/LinkedProfiles";
import { LinkedProfileController } from "./presentation/linked-profile.controller";
import { IdentityModule } from "../identity/identity.module";
import { EmailFamilyMailer } from "./infrastructure/family-mailer";
import { JwtFamilyTokens } from "./infrastructure/family-tokens";
import { FamilyAuthGuard } from "./presentation/family-auth";
import { FamilyAuthController, FamilyController } from "./presentation/family.controller";

/**
 * Contexto "Área da família" (na BD de cada colégio): contas de família — encarregados e alunos
 * maiores — à parte das contas da equipa, alunos, encarregados e a relação entre eles.
 * Mesmo par ES256 do school-api, com audiências próprias.
 */
@Module({
  imports: [
    IdentityModule, // SchoolAuthGuard (mudar de perfil a partir da área da equipa)
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        privateKey: readKeyFile(config.get("SCHOOL_JWT_PRIVATE_KEY_FILE", { infer: true })),
        publicKey: readKeyFile(config.get("SCHOOL_JWT_PUBLIC_KEY_FILE", { infer: true })),
        signOptions: { algorithm: "ES256" },
        verifyOptions: { algorithms: ["ES256"] },
      }),
    }),
  ],
  controllers: [FamilyAuthController, FamilyController, LinkedProfileController],
  providers: [
    {
      // conta única: o perfil de família de quem também é da equipa
      provide: LinkedProfiles,
      inject: [FamilyAuth],
      useFactory: (auth: FamilyAuth) => new LinkedProfiles(auth, new BcryptPasswordHasher(), uuidGenerator, systemClock),
    },
    {
      provide: FamilyAuth,
      inject: [ConfigService, JwtService, SCHOOL_MAILER],
      useFactory: (config: ConfigService<Env, true>, jwt: JwtService, mailer: Mailer) => {
        return new FamilyAuth(
          new EmailFamilyMailer(mailer, config.get("PORTAL_URL_TEMPLATE", { infer: true })),
          new JwtFamilyTokens(jwt, config.get("JWT_EXPIRES_IN_SECONDS", { infer: true })),
          new BcryptPasswordHasher(),
          uuidGenerator,
          systemClock,
          config.get("DEFAULT_PHONE_COUNTRY_CODE", { infer: true }),
        );
      },
    },
    {
      provide: FamilyHome,
      inject: [ConfigService, SCHOOL_MAILER],
      useFactory: (config: ConfigService<Env, true>, mailer: Mailer) => {
        // o convite ao aluno que fez 18 anos vai por email
        return new FamilyHome(systemClock, config.get("DEFAULT_PHONE_COUNTRY_CODE", { infer: true }), new EmailFamilyMailer(mailer, config.get("PORTAL_URL_TEMPLATE", { infer: true })), uuidGenerator);
      },
    },
    FamilyAuthGuard,
  ],
  exports: [FamilyAuth, FamilyAuthGuard],
})
export class FamilyModule {}
