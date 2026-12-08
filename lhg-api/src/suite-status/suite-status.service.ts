/**
 * Coletor do mosaico de suítes (Fase 5 do CRM): a cada 30 s lê o estado de
 * cada suíte nas réplicas do Automo e grava SÓ as mudanças no Supabase do CRM
 * (ops.suite_status, ops.suite_evento, ops.estadia_em_curso e a batida de
 * vida em ops.suite_coleta).
 *
 * - DESLIGADO por padrão (SUITE_STATUS_LIGADO=true liga; ver a config).
 * - Uma consulta por unidade por leitura, num pool PRÓPRIO de 1 conexão por
 *   réplica, com statement_timeout de 5 s: não disputa (nem espera) o pool
 *   dos KPIs, e uma unidade lenta ou fora não atrasa as outras.
 * - Se a leitura anterior de uma unidade ainda não terminou, pula a rodada.
 * - Log só com unidade, contagens e a CLASSE do erro — nenhum dado pessoal.
 */
import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { Pool } from 'pg';
import { unidadeCrm } from '../crm-etl/crm-etl.transformar';
import {
  ehFalhaDeConexao,
  UnidadeIndisponivelError,
} from '../database/tenant-pool.service';
import { getTenant } from '../tenant/tenant.registry';
import * as moment from 'moment-timezone';
import {
  RESERVAS_ANTES_MS,
  RESERVAS_DEPOIS_MS,
  SUITE_STATUS_INTERVALO_MS,
  SUITE_STATUS_TIMEOUT_MS,
  SuiteStatusConfig,
  lerConfigSuiteStatus,
} from './suite-status.config';
import { DestinoSuites, DestinoSuitesPg } from './suite-status.destino';
import {
  EstadoUnidade,
  Leitura,
  RegistroColeta,
  classeDoErro,
  pendentesLocacao,
  pendentesReserva,
  normalizarIds,
  planejar,
} from './suite-status.regras';
import { filaClientesNovos } from '../crm-etl/crm-etl.sob-demanda';
import {
  ParametrosLeitura,
  SQL_TEM_ORDEM,
  sqlLeitura,
} from './suite-status.sql';

/** Lê UMA vez a réplica da unidade (os testes trocam). */
export type Leitor = (
  slug: string,
  sql: string
) => Promise<Record<string, unknown>>;

export interface ResultadoUnidade {
  unidade: string;
  ok: boolean;
  pulou?: boolean;
  erro?: string;
  status?: number;
  eventos?: number;
  emCurso?: number;
}

@Injectable()
export class SuiteStatusService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(SuiteStatusService.name);
  config: SuiteStatusConfig = lerConfigSuiteStatus();
  destino: DestinoSuites | null = null;
  leitor: Leitor = (slug, sql) => this.lerReplica(slug, sql);
  agora: () => Date = () => new Date();

  private estados = new Map<string, EstadoUnidade>();
  /** Fila da carga sob demanda de cliente novo (trocada nos testes). */
  fila = filaClientesNovos;
  /** Unidades cujo estado foi carregado JÁ com a coluna dos acompanhantes. */
  private acompCarregado = new Set<string>();
  private temOrdem = new Map<string, boolean>();
  private rodando = new Set<string>();
  private ultimaOk = new Map<string, string>();
  private falhando = new Set<string>();
  private pools = new Map<string, Pool>();
  private timer: NodeJS.Timeout | null = null;

  onApplicationBootstrap() {
    if (!this.config.ativo) {
      this.logger.log(
        `suite_status: coletor DESLIGADO (${this.config.motivo})`
      );
      return;
    }
    this.destino ??= new DestinoSuitesPg(
      this.config.urlDestino,
      this.config.schema,
      this.config.ca
    );
    this.logger.log(
      `suite_status: coletor ATIVO a cada ${SUITE_STATUS_INTERVALO_MS / 1000}s, schema=${this.config.schema}, unidades=${this.config.unidades.join(',')}`
    );
    this.timer = setInterval(
      () => void this.rodada(),
      SUITE_STATUS_INTERVALO_MS
    );
    this.timer.unref();
  }

  async onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    for (const p of this.pools.values()) await p.end().catch(() => undefined);
    this.pools.clear();
    await this.destino?.fechar().catch(() => undefined);
  }

  /** Uma rodada: todas as unidades em paralelo e isoladas. */
  async rodada(): Promise<ResultadoUnidade[]> {
    const r = await Promise.allSettled(
      this.config.unidades.map(u => this.coletar(u))
    );
    return r.map((x, i) =>
      x.status === 'fulfilled'
        ? x.value
        : {
            unidade: this.config.unidades[i],
            ok: false,
            erro: classeDoErro(x.reason),
          }
    );
  }

  async coletar(unidade: string): Promise<ResultadoUnidade> {
    if (this.rodando.has(unidade)) return { unidade, ok: true, pulou: true };
    this.rodando.add(unidade);
    try {
      return await this.coletarUma(unidade);
    } finally {
      this.rodando.delete(unidade);
    }
  }

  private async coletarUma(unidade: string): Promise<ResultadoUnidade> {
    const destino = this.destino!;
    const tenant = getTenant(unidade);
    if (!tenant)
      return { unidade, ok: false, erro: 'unidade fora do registry' };
    const agoraIso = this.agora().toISOString();

    // A coluna dos acompanhantes existe no destino? (O CRM pode criá-la com
    // o coletor rodando.) Quando passa a existir, recarrega o estado da
    // unidade: as estadias abertas são regravadas com os acompanhantes.
    const comAcomp = await destino.acompanhantes().catch(() => false);
    if (comAcomp !== this.acompCarregado.has(unidade)) {
      this.estados.delete(unidade);
      if (comAcomp) this.acompCarregado.add(unidade);
      else this.acompCarregado.delete(unidade);
    }

    // Sem o estado gravado, não dá para saber o que mudou: carrega antes de ler.
    let anterior = this.estados.get(unidade);
    if (!anterior) {
      try {
        anterior = await destino.carregar(
          unidade,
          this.config.reservas,
          comAcomp
        );
        this.estados.set(unidade, anterior);
        // Carga sob demanda: quem já estava em curso/reservado ao (re)carregar.
        this.enfileirarClientes(
          unidade,
          [...anterior.emCurso.values()],
          [...anterior.reservas.values()]
        );
      } catch (e) {
        return this.falhou(unidade, 'destino', e);
      }
    }

    let leitura: Leitura;
    try {
      let temOrdem = this.temOrdem.get(unidade);
      if (temOrdem === undefined) {
        temOrdem = !!(await this.leitor(unidade, SQL_TEM_ORDEM)).tem_ordem;
        this.temOrdem.set(unidade, temOrdem);
      }
      const p: ParametrosLeitura = {
        categorias: tenant.suiteCategoryIds,
        marca: anterior.marca,
        pendentes: anterior.pendentes,
        pendentesLocacao: pendentesLocacao(anterior),
        temOrdem,
        reservas: this.config.reservas
          ? {
              ...janelaReservas(this.agora(), unidadeCrm(unidade).fuso),
              pendentes: pendentesReserva(anterior),
            }
          : null,
      };
      leitura = normalizarLeitura(await this.leitor(unidade, sqlLeitura(p)));
      // Sem a coluna no destino, ignora os acompanhantes (grava como antes).
      if (!comAcomp)
        leitura = {
          ...leitura,
          em_curso: leitura.em_curso.map(x => ({
            ...x,
            ids_acompanhantes: null,
          })),
        };
    } catch (e) {
      const coleta: RegistroColeta = {
        unidade,
        ultima_leitura_em: agoraIso,
        ultima_ok_em: null,
        ok: false,
        erro: classeDoErro(e),
        replay_em: null,
        wal_em_dia: null,
        atraso_s: null,
        suites: null,
      };
      await destino.gravarColeta(coleta).catch(() => undefined);
      return this.falhou(unidade, 'réplica', e);
    }

    const plano = planejar(
      unidade,
      unidadeCrm(unidade).fuso,
      anterior,
      leitura,
      agoraIso
    );
    const coleta: RegistroColeta = {
      unidade,
      ultima_leitura_em: agoraIso,
      ultima_ok_em: agoraIso,
      ok: true,
      erro: null,
      replay_em: leitura.replay_em,
      wal_em_dia: leitura.wal_em_dia,
      // Pelo relógio DESTE servidor: o relógio de algumas réplicas está
      // adiantado (Ipiranga ~10 min), e now() da réplica inflava o atraso.
      atraso_s: atrasoPeloReplay(
        leitura.replay_em,
        this.agora(),
        leitura.atraso_s
      ),
      suites: leitura.abertos.length,
    };
    try {
      await destino.gravar(unidade, plano, coleta);
    } catch (e) {
      return this.falhou(unidade, 'destino', e);
    }
    // Só avança o que está em memória depois de gravado.
    this.estados.set(unidade, plano.novoEstado);
    // Carga sob demanda (CRM_SOB_DEMANDA): os clientes que mudaram/entraram.
    this.enfileirarClientes(unidade, plano.emCurso, plano.reservas);
    this.ultimaOk.set(unidade, agoraIso);
    if (this.falhando.delete(unidade))
      this.logger.log(`suite_status.normalizou unidade=${unidade}`);
    return {
      unidade,
      ok: true,
      status: plano.status.length,
      eventos: plano.eventos.length,
      emCurso: plano.emCurso.length,
    };
  }

  /**
   * Titulares, acompanhantes e clientes das reservas vão para a fila da carga
   * sob demanda (só com o job ligado; quem já está no CRM é descartado lá).
   */
  private enfileirarClientes(
    unidade: string,
    emCurso: readonly {
      id_cliente: number | null;
      ids_acompanhantes: number[] | null;
    }[],
    reservas: readonly { id_cliente: number | null }[]
  ): void {
    if (!this.fila.ativa) return;
    this.fila.enfileirar(unidade, [
      ...emCurso.flatMap(e => [e.id_cliente, ...(e.ids_acompanhantes ?? [])]),
      ...reservas.map(r => r.id_cliente),
    ]);
  }

  /** Loga só na TRANSIÇÃO para falha (não a cada 30 s). */
  private falhou(
    unidade: string,
    onde: 'réplica' | 'destino',
    e: unknown
  ): ResultadoUnidade {
    const erro = classeDoErro(e);
    if (!this.falhando.has(unidade)) {
      this.falhando.add(unidade);
      this.logger.warn(
        `suite_status.erro unidade=${unidade} em=${onde} erro=${erro}`
      );
    }
    return { unidade, ok: false, erro };
  }

  /** Pool próprio por réplica: 1 conexão, statement_timeout de 5 s. */
  private async lerReplica(
    slug: string,
    sql: string
  ): Promise<Record<string, unknown>> {
    let pool = this.pools.get(slug);
    if (!pool) {
      const t = getTenant(slug);
      const url = t ? process.env[t.databaseUrlEnv] : undefined;
      if (!url) throw new Error(`suite_status: sem URL da réplica de ${slug}`);
      pool = new Pool({
        connectionString: url,
        max: 1,
        idleTimeoutMillis: 120_000,
        connectionTimeoutMillis: 5_000,
        statement_timeout: SUITE_STATUS_TIMEOUT_MS,
        query_timeout: SUITE_STATUS_TIMEOUT_MS + 2_000,
        application_name: 'lhg-suite-status',
      });
      pool.on('error', () => undefined);
      this.pools.set(slug, pool);
    }
    try {
      const r = await pool.query(sql);
      return (r.rows[0] ?? {}) as Record<string, unknown>;
    } catch (e) {
      throw ehFalhaDeConexao(e) ? new UnidadeIndisponivelError(slug, e) : e;
    }
  }
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** O driver devolve json já parseado; garante números e listas. */
export function normalizarLeitura(r: Record<string, unknown>): Leitura {
  const lista = (v: unknown) =>
    (Array.isArray(v)
      ? v
      : typeof v === 'string'
        ? JSON.parse(v)
        : []) as Record<string, unknown>[];
  return {
    em_recuperacao: (r.em_recuperacao as boolean | null) ?? null,
    wal_em_dia: (r.wal_em_dia as boolean | null) ?? null,
    replay_em: (r.replay_em as string | null) ?? null,
    atraso_s: num(r.atraso_s),
    abertos: lista(r.abertos).map(linhaHistorico),
    eventos: lista(r.eventos).map(linhaHistorico),
    em_curso: lista(r.em_curso).map(x => ({
      id_locacao: Number(x.id_locacao),
      id_estadia: num(x.id_estadia),
      id_apartamento: Number(x.id_apartamento),
      id_cliente: num(x.id_cliente),
      inicio: String(x.inicio),
      ids_acompanhantes: normalizarIds(
        Array.isArray(x.ids_acompanhantes)
          ? (x.ids_acompanhantes as (number | string)[])
          : null
      ),
    })),
    fechadas: lista(r.fechadas).map(x => ({
      id_locacao: Number(x.id_locacao),
      tipo_fim: String(x.tipo_fim),
      fim: (x.fim as string | null) ?? null,
    })),
    // Só quando a consulta pediu reservas (a coluna existe).
    ...('reservas' in r
      ? {
          reservas: lista(r.reservas).map(x => ({
            id_reserva: Number(x.id_reserva),
            versao: num(x.versao),
            id_apartamento_reservado: num(x.id_apartamento_reservado),
            categoria_id: num(x.categoria_id),
            inicio_previsto: String(x.inicio_previsto),
            fim_previsto: (x.fim_previsto as string | null) ?? null,
            periodo: (x.periodo as string | null) ?? null,
            origem: String(x.origem),
            id_cliente: num(x.id_cliente),
            id_reserva_externa: (x.id_reserva_externa as string | null) ?? null,
            cancelada_em: (x.cancelada_em as string | null) ?? null,
            no_show: x.no_show === true,
            id_locacao: num(x.id_locacao),
            criada_em: (x.criada_em as string | null) ?? null,
          })),
        }
      : {}),
  };
}

const FMT_JANELA = 'YYYY-MM-DD HH:mm:ss';

/** Janela das reservas (agora−12 h a agora+24 h) em hora LOCAL da unidade. */
export function janelaReservas(
  agora: Date,
  fuso: string
): { desde: string; ate: string } {
  const local = moment(agora).tz(fuso);
  return {
    desde: local.clone().subtract(RESERVAS_ANTES_MS, 'ms').format(FMT_JANELA),
    ate: local.clone().add(RESERVAS_DEPOIS_MS, 'ms').format(FMT_JANELA),
  };
}

/** Atraso = agora (este servidor) − último replay (carimbo do primário). */
export function atrasoPeloReplay(
  replayEm: string | null,
  agora: Date,
  reserva: number | null
): number | null {
  if (!replayEm) return reserva;
  const t = Date.parse(replayEm);
  return Number.isFinite(t)
    ? Math.max(0, Math.round((agora.getTime() - t) / 1000))
    : reserva;
}

function linhaHistorico(x: Record<string, unknown>) {
  return {
    id_apartamento: Number(x.id_apartamento),
    suite: String(x.suite),
    categoria_id: Number(x.categoria_id),
    categoria: String(x.categoria),
    id_historico: Number(x.id_historico),
    id_apartamentostate: Number(x.id_apartamentostate),
    estado: String(x.estado),
    inicio: String(x.inicio),
    fim: (x.fim as string | null) ?? null,
    id_estadia: num(x.id_estadia),
  };
}
