import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  INTERVALO_REVOGACOES_MS,
  JANELA_REVOGACOES_MS,
  registrarRevogacao,
} from './sessoes-revogadas';

/**
 * Mantém o mapa de revogações em memória: carrega a janela no boot e relê a
 * cada 15 s só o que mudou (consulta pelo índice de sessoesRevogadasEm).
 * Falha na leitura: mantém o que já tinha (não derruba ninguém por isso).
 */
@Injectable()
export class SessoesRevogadasService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger('SessoesRevogadas');
  private timer?: NodeJS.Timeout;
  private desde = 0;

  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap() {
    this.desde = Date.now() - JANELA_REVOGACOES_MS;
    void this.ler();
    this.timer = setInterval(() => void this.ler(), INTERVALO_REVOGACOES_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Revogações com sessoesRevogadasEm > desde (ms); avança o cursor. */
  async revogacoesDesde(desdeMs: number) {
    const linhas = await this.prisma.prismaOnline.user.findMany({
      where: { sessoesRevogadasEm: { gt: new Date(desdeMs) } },
      select: { id: true, sessoesRevogadasEm: true },
    });
    return linhas.map((l) => ({
      id: l.id,
      em: l.sessoesRevogadasEm!.getTime(),
    }));
  }

  async ler(): Promise<void> {
    try {
      const itens = await this.revogacoesDesde(this.desde);
      for (const i of itens) {
        registrarRevogacao(i.id, i.em);
        if (i.em > this.desde) this.desde = i.em;
      }
    } catch (e) {
      this.logger.warn(
        `leitura das revogações falhou (${(e as Error)?.name ?? 'erro'}); mantém o mapa atual`,
      );
    }
  }
}
