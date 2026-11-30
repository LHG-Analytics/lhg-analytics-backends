import {
  Controller,
  Get,
  Headers,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Public } from './decorators/public.decorator';
import { chaveInternaConfere } from './sessoes-revogadas';
import { SessoesRevogadasService } from './sessoes-revogadas.service';

/**
 * GET /api/internal/sessoes-revogadas?desde=<ms> — só para o lhg-api (mesma
 * instância), que guarda as revogações em memória. Credencial no header
 * x-lhg-interno (derivada do JWT_SECRET). Devolve só id e instante: nenhum
 * dado pessoal.
 */
@Controller('internal')
export class SessoesRevogadasController {
  constructor(
    private readonly servico: SessoesRevogadasService,
    private readonly config: ConfigService,
  ) {}

  @Public()
  @Get('sessoes-revogadas')
  async listar(
    @Headers('x-lhg-interno') chave: string | undefined,
    @Query('desde') desde: string | undefined,
  ) {
    if (!chaveInternaConfere(chave, this.config.get<string>('JWT_SECRET'))) {
      throw new UnauthorizedException();
    }
    const desdeMs = Number(desde);
    const itens = await this.servico.revogacoesDesde(
      Number.isFinite(desdeMs) && desdeMs > 0 ? desdeMs : 0,
    );
    return { agora: Date.now(), itens };
  }
}
