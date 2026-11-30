import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import {
  INTERVALO_REVOGACOES_MS,
  JANELA_REVOGACOES_MS,
  chaveInterna,
  registrarRevogacao,
} from './sessoes-revogadas';

/** O authentication na mesma instância (PM2: auth em :3005, prefixo /api). */
export const URL_PADRAO_REVOGACOES = 'http://127.0.0.1:3005/api/internal/sessoes-revogadas';
const TIMEOUT_MS = 5000;

/**
 * Lê as revogações do authentication a cada 15 s (só as novas: ?desde=) e
 * alimenta o mapa em memória do guard. Falhou (auth reiniciando, rede): mantém
 * o que já tinha e tenta no próximo ciclo — não derruba ninguém por isso.
 */
@Injectable()
export class SessoesRevogadasService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('SessoesRevogadas');
  private timer?: NodeJS.Timeout;
  private desde = 0;
  private falhando = false;

  onApplicationBootstrap() {
    if (!process.env.JWT_SECRET) return;
    this.desde = Date.now() - JANELA_REVOGACOES_MS;
    void this.ler();
    this.timer = setInterval(() => void this.ler(), INTERVALO_REVOGACOES_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async ler(): Promise<void> {
    const segredo = process.env.JWT_SECRET;
    if (!segredo) return;
    const base = process.env.SESSOES_REVOGADAS_URL || URL_PADRAO_REVOGACOES;
    try {
      const r = await fetch(`${base}?desde=${this.desde}`, {
        headers: { 'x-lhg-interno': chaveInterna(segredo) },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const corpo = (await r.json()) as { itens?: { id: number; em: number }[] };
      for (const i of corpo.itens ?? []) {
        if (typeof i?.id !== 'number' || typeof i?.em !== 'number') continue;
        registrarRevogacao(i.id, i.em);
        if (i.em > this.desde) this.desde = i.em;
      }
      if (this.falhando) this.logger.log('leitura das revogações voltou');
      this.falhando = false;
    } catch (e) {
      // Um aviso por sequência de falhas (o auth pode estar subindo).
      if (!this.falhando)
        this.logger.warn(`leitura das revogações falhou (${(e as Error)?.message ?? 'erro'}); mantém o mapa atual`);
      this.falhando = true;
    }
  }
}
