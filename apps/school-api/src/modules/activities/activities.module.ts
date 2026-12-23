import { Module } from "@nestjs/common";
import { systemClock } from "../../../../../libs/kernel/src/infrastructure/system";
import { FamilyModule } from "../family/family.module";
import { GradingModule } from "../grading/grading.module";
import { HrModule } from "../hr/hr.module";
import { IdentityModule } from "../identity/identity.module";
import { Activities } from "./application/Activities";
import { ActivitiesController, FamilyActivitiesController } from "./presentation/activities.controller";

/** Contexto "Atividades" (na BD de cada colégio): tarefas, atividades de férias e trabalhos dos professores. */
@Module({
  imports: [IdentityModule, FamilyModule, GradingModule, HrModule],
  controllers: [ActivitiesController, FamilyActivitiesController],
  providers: [{ provide: Activities, useFactory: () => new Activities(systemClock) }],
})
export class ActivitiesModule {}
