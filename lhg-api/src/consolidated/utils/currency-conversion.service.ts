/**
 * Câmbio USD→BRL do LIV para as visões CONSOLIDADAS.
 *
 * Lê a app.cambio_dia do CRM (PTAX de venda do BCB, uma linha por dia civil),
 * a MESMA tabela que o CRM usa, pela conexão do ETL (CRM_ETL_DATABASE_URL,
 * papel crm_etl_lhg). Esse papel só tem SELECT nessa tabela. O pooler está em
 * modo transação, então nada de SET de sessão: a leitura roda em
 * BEGIN READ ONLY … COMMIT.
 *
 * A conversão é feita registro a registro, pelo dia comercial (ver cambio.ts).
 * Este serviço só entrega as taxas de um período. Sem taxa para um dia (nem nos
 * 3 dias anteriores), a carga dá erro e o LIV sai do consolidado com log de
 * erro. Não há mais taxa fixa de reserva: um número errado é pior que a falta.
 */
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { UnitKey } from '../database/database.interfaces';
import { lerCa } from '../../crm-etl/crm-etl.config';
import { opcoesConexao } from '../../crm-etl/crm-etl.destino';
import {
  isoDeBr,
  janelaDoPeriodo,
  LinhaCambio,
  montarTaxas,
  TaxasDia,
} from './cambio';

/** Unidades que operam em dólar. */
const UNIDADES_USD: ReadonlySet<UnitKey> = new Set<UnitKey>(['liv']);

/**
 * As linhas de [desde, ate] e mais a última linha ANTERIOR a `desde`, que
 * serve de "última taxa anterior".
 */
export const SQL_CAMBIO = `
  SELECT dia::text AS dia, venda::float8 AS venda FROM app.cambio_dia
   WHERE moeda = 'USD' AND dia BETWEEN $1::date AND $2::date
  UNION ALL
  (SELECT dia::text, venda::float8 FROM app.cambio_dia
    WHERE moeda = 'USD' AND dia < $1::date ORDER BY dia DESC LIMIT 1)`;

/** De onde vêm as linhas (o teste injeta uma fonte falsa). */
export interface FonteCambio {
  linhas(desde: string, ate: string): Promise<LinhaCambio[]>;
}

class FontePgCrm implements FonteCambio {
  private pool: Pool | null = null;

  private obterPool(): Pool {
    if (this.pool) return this.pool;
    const url = (process.env.CRM_ETL_DATABASE_URL ?? '').trim();
    if (!url)
      throw new Error('sem CRM_ETL_DATABASE_URL: câmbio do LIV indisponível');
    const ca = lerCa(process.env.CRM_ETL_DB_CA);
    if (ca === 'invalida')
      throw new Error('CRM_ETL_DB_CA inválida: câmbio do LIV indisponível');
    this.pool = new Pool({
      ...opcoesConexao(url, ca),
      max: 1,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
    });
    this.pool.on('error', () => undefined);
    return this.pool;
  }

  async linhas(desde: string, ate: string): Promise<LinhaCambio[]> {
    const cli = await this.obterPool().connect();
    try {
      await cli.query('BEGIN READ ONLY');
      const r = await cli.query(SQL_CAMBIO, [desde, ate]);
      await cli.query('COMMIT');
      return r.rows.map((x: { dia: string; venda: number }) => ({
        dia: x.dia,
        venda: Number(x.venda),
      }));
    } catch (e) {
      await cli.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      cli.release();
    }
  }

  async fechar() {
    await this.pool?.end().catch(() => undefined);
  }
}

/** Hoje no fuso de Quito (YYYY-MM-DD): até este dia a tabela tem de ter linha. */
export function hojeEmQuito(agora: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Guayaquil',
  }).format(agora);
}

@Injectable()
export class CurrencyConversionService implements OnModuleDestroy {
  private readonly logger = new Logger(CurrencyConversionService.name);
  /** A linha de hoje é provisória até amanhã: o cache dura 1 h. */
  static readonly CACHE_TTL_MS = 60 * 60 * 1000;
  private readonly cache = new Map<string, { taxas: TaxasDia; em: number }>();
  private fonte: FonteCambio = new FontePgCrm();
  private agora: () => Date = () => new Date();

  /** Só para teste: troca a fonte e o relógio. */
  usarFonte(fonte: FonteCambio, agora?: () => Date) {
    this.fonte = fonte;
    if (agora) this.agora = agora;
    this.cache.clear();
  }

  async onModuleDestroy() {
    if (this.fonte instanceof FontePgCrm) await this.fonte.fechar();
  }

  /** A unidade precisa de conversão? */
  converte(unit: UnitKey): boolean {
    return UNIDADES_USD.has(unit);
  }

  /**
   * As taxas que cobrem um período da consulta (DD/MM/YYYY), ou undefined se a
   * unidade já está em BRL. Dá erro se faltar taxa (ver montarTaxas).
   */
  async taxasDoPeriodo(
    unit: UnitKey,
    inicioBr: string,
    fimBr: string
  ): Promise<TaxasDia | undefined> {
    if (!this.converte(unit)) return undefined;
    const { desde, ate } = janelaDoPeriodo(isoDeBr(inicioBr), isoDeBr(fimBr));
    const chave = `${desde}|${ate}`;
    const agora = this.agora();
    const cached = this.cache.get(chave);
    if (
      cached &&
      agora.getTime() - cached.em < CurrencyConversionService.CACHE_TTL_MS
    )
      return cached.taxas;

    let linhas: LinhaCambio[];
    try {
      linhas = await this.fonte.linhas(desde, ate);
    } catch (e) {
      if (cached) {
        this.logger.warn(
          `cambio.fonte_falhou usando_cache desde=${desde} ate=${ate}`
        );
        return cached.taxas;
      }
      throw new Error(`câmbio indisponível: ${(e as Error).message}`);
    }
    const { taxas, faltando } = montarTaxas(
      desde,
      ate,
      linhas,
      hojeEmQuito(agora)
    );
    if (faltando.length) {
      this.logger.warn(
        `cambio.faltando dias=${faltando.length} (${faltando.slice(0, 5).join(',')}${faltando.length > 5 ? ',…' : ''}) usando a última taxa anterior`
      );
    }
    this.cache.set(chave, { taxas, em: agora.getTime() });
    return taxas;
  }
}
