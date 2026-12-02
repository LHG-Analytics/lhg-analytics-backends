import { Module } from '@nestjs/common';
import { SuiteStatusService } from './suite-status.service';

/** Coletor do mosaico de suítes (Automo → ops do Supabase do CRM). Sem rota HTTP; desligado por padrão. */
@Module({
  providers: [SuiteStatusService],
})
export class SuiteStatusModule {}
