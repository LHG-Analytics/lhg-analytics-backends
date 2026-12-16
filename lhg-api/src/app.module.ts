import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import {
  ConcurrencyUtilsModule,
  DateUtilsModule,
  QueryUtilsModule,
  ValidationModule,
} from '@lhg/utils';
import { HealthController } from './health.controller';
import { DatabaseModule } from './database/database.module';
import { CacheModule } from './cache/cache.module';
import { RestaurantModule } from './restaurant/restaurant.module';
import { GovernanceModule } from './governance/governance.module';
import { BookingsModule } from './bookings/bookings.module';
import { CompanyModule } from './company/company.module';
import { ConsolidatedModule } from './consolidated/consolidated.module';
import { PainelModule } from './painel/painel.module';
import { ReplicaModule } from './replica/replica.module';
import { NpsModule } from './nps/nps.module';
import { CrmEtlModule } from './crm-etl/crm-etl.module';
import { SuiteStatusModule } from './suite-status/suite-status.module';
import { SessoesRevogadasService } from './auth/sessoes-revogadas.service';

@Module({
  imports: [
    DateUtilsModule,
    ValidationModule,
    QueryUtilsModule,
    ConcurrencyUtilsModule,
    ThrottlerModule.forRoot([{ ttl: 60000, limit: 300 }]),
    DatabaseModule,
    CacheModule,
    // Vigia das réplicas do Automo (e-mail + "dados até…"); rota estática api/replicas.
    ReplicaModule,
    // ConsolidatedModule ANTES dos módulos de unidade: as rotas estáticas
    // /consolidated/api/... precisam registrar antes das paramétricas
    // /:unit/api/... (senão ':unit' captura o segmento 'consolidated').
    ConsolidatedModule,
    // API servidor-a-servidor do NPS LHG (HMAC; desligada sem NPS_HMAC_KEYS/_EXTRA).
    NpsModule,
    // Job do CRM (Automo → raw do Supabase do CRM); sem rota, desligado sem env.
    CrmEtlModule,
    SuiteStatusModule,
    RestaurantModule,
    GovernanceModule,
    BookingsModule,
    CompanyModule,
    PainelModule,
  ],
  controllers: [HealthController],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    // Logout no HUB: lê as sessões revogadas do authentication a cada 15 s.
    SessoesRevogadasService,
  ],
})
export class AppModule {}
