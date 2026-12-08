import { Module } from '@nestjs/common';
import { CrmEtlService } from './crm-etl.service';
import { CrmSobDemandaService } from './crm-etl.sob-demanda';

/**
 * Job do CRM (Automo → raw do Supabase do CRM) e a carga sob demanda de
 * cliente novo (CRM_SOB_DEMANDA). Sem rota HTTP; desligados sem env.
 */
@Module({
  providers: [CrmEtlService, CrmSobDemandaService],
})
export class CrmEtlModule {}
