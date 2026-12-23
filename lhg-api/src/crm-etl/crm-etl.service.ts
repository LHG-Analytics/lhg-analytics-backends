/**
 * Job do CRM: lê as réplicas do Automo pelos pools do lhg-api e grava no
 * schema `raw` do Supabase do CRM. NÃO abre conexão nova com o Automo e não
 * expõe rota HTTP.
 *
 * Roda DENTRO da janela da madrugada (CRM_ETL_JANELA, hora de São Paulo),
 * conferindo a cada 10 min:
 *  - histórico (backfill): enquanto a marca d'água da unidade estiver atrasada
 *    mais de 2 dias, grava blocos de 1 mês de check-outs, sem sobreposição; o
 *    que não couber numa noite continua na seguinte;
 *  - incremental: uma vez por noite, relê de (marca d'água − N dias) até agora,
 *    para pegar estornos, itens cancelados e ajustes tardios.
 * FORA da janela, a carga INTRADIA (CRM_ETL_RESERVAS_INTERVALO_MIN, padrão 30
 * min) relê SÓ as reservas recentes e futuras e faz upsert em raw.reservas
 * (mesmo SQL, mesma trava por unidade, sem etl_runs), para o CRM ver reservas,
 * cancelamentos e no-show no mesmo dia.
 * Desligado sem CRM_ETL_DATABASE_URL e sem CRM_DOC_HMAC_KEYS (o lhg-api sobe
 * igual). Log só com unidade, janela, contagens e tempo — nenhum dado pessoal.
 */
import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import * as crypto from 'crypto';
import * as moment from 'moment-timezone';
import { TenantPoolService } from '../database/tenant-pool.service';
import { getTenant } from '../tenant/tenant.registry';
import { CrmEtlConfig, dentroDaJanela, lerConfigCrmEtl } from './crm-etl.config';
import { Contagens, DestinoCrm, DestinoPg, ExecucaoEtl, LinhaNascimento } from './crm-etl.destino';
import {
  SQL_CAPACIDADES,
  SQL_COLABORADORES,
  SQL_NASCIMENTOS,
  SQL_ITENS,
  SQL_PACOTES_RESERVA,
  SQL_RESERVAS,
  SQL_TABELA_PRECO,
  sqlEstadias,
  sqlPessoas,
} from './crm-etl.sql';
import {
  colaboradorRaw,
  diaMes,
  LinhaColaborador,
  LinhaEstadia,
  LinhaItem,
  LinhaPacoteReserva,
  LinhaPessoa,
  LinhaReserva,
  listaCupons,
  OUTRO_CUPOM,
  RawReserva,
  transformar,
  unidadeCrm,
} from './crm-etl.transformar';
import { Genero, SQL_DICIONARIO_NOMES, montarDicionario } from './crm-etl.genero';
import {
  contagensPiiVazias,
  excluido,
  LinhaPessoaPii,
  linhaPii,
  modoPii,
  RawClientePii,
} from './crm-etl.pii';
import { DestinoPii, DestinoPiiPg, ExecucaoPii } from './crm-etl.pii-destino';
import { SQL_PII_DADOS, SQL_PII_VERSOES } from './crm-etl.sql';
import { FilaClientesNovos, filaClientesNovos } from './crm-etl.sob-demanda';
import { ExcluidosLgpd } from './crm-etl.lgpd';

/** Token opcional (testes): destino falso da PII. */
export const CRM_PII_DESTINO = 'CRM_PII_DESTINO';
/** Clientes por consulta ao Automo na passada de PII. */
export const CRM_PII_LOTE_LEITURA = 5000;

const FMT = 'YYYY-MM-DDTHH:mm:ss.SSS';
/** Tokens opcionais (testes): destino falso e configuração explícita. */
export const CRM_ETL_DESTINO = 'CRM_ETL_DESTINO';
export const CRM_ETL_CONFIG = 'CRM_ETL_CONFIG';
export const CRM_ETL_INTERVALO_MS = 10 * 60_000;
/** Marca d'água mais atrasada que isto → histórico (blocos de 1 mês). */
export const CRM_ETL_ATRASO_BACKFILL_DIAS = 2;
/** Carga intradia de raw.reservas: confere a cada minuto se já deu o intervalo. */
export const CRM_ETL_RESERVAS_TICK_MS = 60_000;
/** Teto de uma carga intradia (todas as unidades); o que passar fica para a próxima. */
export const CRM_ETL_RESERVAS_TETO_MS = 5 * 60_000;
/** Falhas seguidas da mesma unidade que viram ALERTA no log. */
export const CRM_ETL_RESERVAS_ALERTA_FALHAS = 3;
/** Janela da carga intradia: criadas/iniciadas nos últimos N dias e início até M dias à frente. */
export const CRM_ETL_RESERVAS_PASSADO_DIAS = 2;
export const CRM_ETL_RESERVAS_FUTURO_DIAS = 90;
/** Dicionário de nomes (A1): relido uma vez por dia por unidade. */
export const CRM_ETL_DICIONARIO_TTL_MS = 24 * 3600_000;

/** Soma/subtrai em texto local (sem fuso), sem passar por horário de verão. */
const somar = (local: string, n: number, un: 'days' | 'months') => moment.utc(local, FMT).add(n, un).format(FMT);

/** Só contagens para o log (nunca o código); vazio se o cupom não foi enviado. */
function contagemCupons(reservas: RawReserva[]): string {
  if (!reservas.some((r) => 'cupom_codigo' in r)) return '';
  const outros = reservas.filter((r) => r.cupom_codigo === OUTRO_CUPOM).length;
  return ` cupons=${reservas.filter((r) => r.cupom_codigo).length - outros} outros=${outros}`;
}

@Injectable()
export class CrmEtlService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CrmEtlService.name);
  readonly config: CrmEtlConfig;
  private destino: DestinoCrm | null = null;
  private timer: NodeJS.Timeout | null = null;
  private rodando = false;
  private timerReservas: NodeJS.Timeout | null = null;
  private rodandoReservas = false;
  /** Início (ms) da última carga intradia de reservas. */
  private ultimaReservas = 0;
  /** Unidade → falhas seguidas da carga intradia. */
  private falhasReservas = new Map<string, number>();
  /** Unidade → dia (São Paulo) do último incremental ok. */
  private incrementalFeito = new Map<string, string>();
  private capacidades = new Map<string, { tem_ordem: boolean; pode_tabela: boolean; pode_pacotes: boolean }>();
  private dicionarios = new Map<string, { em: number; dic: ReadonlyMap<string, Genero> }>();
  private destinoPii: DestinoPii | null = null;
  /** Unidade → dia (São Paulo) da última passada de PII ok. */
  private piiFeito = new Map<string, string>();
  /** Unidades com a recarga de raw.reservas (CRM_ETL_RECARGA_RESERVAS_DESDE) feita neste processo. */
  private recargaFeita = new Set<string>();
  /** Recarga esperando as colunas novas: avisa uma vez por processo. */
  private recargaAvisada = false;
  /** Lista de campanhas indisponível: avisa uma vez por processo. */
  private cuponsAvisado = false;
  /** M1 ausente: avisa uma vez por dia, sem falhar. */
  private piiSemTabelaAvisado: string | null = null;
  /** Unidade → dia (São Paulo) da última passada F4 (aniversário + colaboradores) ok. */
  private f4Feito = new Map<string, string>();

  /** Fila da carga sob demanda: os clientes das reservas intradia (só enfileira com ela ligada). */
  fila: FilaClientesNovos = filaClientesNovos;

  /** Relógio (ms); trocado nos testes. */
  relogio: () => number = Date.now;

  constructor(
    private readonly pools: TenantPoolService,
    @Optional() @Inject(CRM_ETL_DESTINO) destino?: DestinoCrm,
    @Optional() @Inject(CRM_ETL_CONFIG) config?: CrmEtlConfig,
    @Optional() @Inject(CRM_PII_DESTINO) destinoPii?: DestinoPii,
  ) {
    this.config = config ?? lerConfigCrmEtl();
    if (destino) this.destino = destino;
    if (destinoPii) this.destinoPii = destinoPii;
  }

  onApplicationBootstrap() {
    if (!this.config.ativo) {
      this.logger.log(`crm_etl: desligado (${this.config.motivo})`);
      return;
    }
    this.destino ??= new DestinoPg(this.config.urlDestino, this.config.schema, this.config.ca);
    this.logger.log(
      `crm_etl: ATIVO unidades=${this.config.unidades.length} schema=${this.config.schema} ` +
        `janela=${this.config.janela.join('-')}h chave=${this.config.chave!.id} ` +
        `tls=${this.config.ca ? 'certificado verificado' : 'só criptografia (sem CRM_ETL_DB_CA)'}`,
    );
    if (this.config.pii) {
      this.destinoPii ??= new DestinoPiiPg(this.config.urlDestino, this.config.schema, this.config.ca);
      this.logger.log(
        `crm_pii: ATIVO unidades=${this.config.pii.unidades.join(',')} chave=${this.config.pii.chave.id} ` +
          `hash=${this.config.chave!.id}`,
      );
    } else {
      this.logger.log(`crm_pii: desligado (${this.config.piiMotivo})`);
    }
    this.timer = setInterval(() => void this.ciclo(), CRM_ETL_INTERVALO_MS);
    this.timer.unref();
    if (this.config.reservasIntervaloMin) {
      this.logger.log(`crm_etl.reservas_intradia: ATIVO a cada ${this.config.reservasIntervaloMin} min fora da janela`);
      this.timerReservas = setInterval(() => void this.cicloReservas(), CRM_ETL_RESERVAS_TICK_MS);
      this.timerReservas.unref();
    } else {
      this.logger.log('crm_etl.reservas_intradia: desligada');
    }
  }

  async onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    if (this.timerReservas) clearInterval(this.timerReservas);
    await this.destino?.fechar().catch(() => undefined);
    await this.destinoPii?.fechar().catch(() => undefined);
  }

  /** Um ciclo do agendador. */
  async ciclo(agoraMs = this.relogio()): Promise<void> {
    if (this.rodando || this.rodandoReservas || !this.destino || !this.config.ativo) return;
    const horaSp = moment.tz(agoraMs, 'America/Sao_Paulo').hours();
    if (!dentroDaJanela(horaSp, this.config.janela)) return;
    this.rodando = true;
    try {
      for (const slug of this.config.unidades) {
        try {
          await this.processarUnidade(slug, agoraMs);
        } catch {
          // já registrado em executar(); segue para a próxima unidade
        }
      }
      // Recarga só de raw.reservas (colunas novas), depois das estadias, uma vez por processo.
      if (this.config.recargaReservasDesde) {
        for (const slug of this.config.unidades) {
          if (this.recargaFeita.has(slug)) continue;
          if (!dentroDaJanela(moment.tz(this.relogio(), 'America/Sao_Paulo').hours(), this.config.janela)) break;
          try {
            if (await this.recarregarReservas(slug, agoraMs)) this.recargaFeita.add(slug);
            else break; // colunas ou lista de campanhas ainda indisponíveis: tenta no próximo ciclo
          } catch {
            // já registrado em recarregarReservas(); tenta de novo no próximo ciclo
          }
        }
      }
      // F4 (aniversário e colaboradores) depois das estadias, uma vez por noite por unidade.
      const diaF4 = moment.tz(agoraMs, 'America/Sao_Paulo').format('YYYY-MM-DD');
      for (const slug of this.config.unidades) {
        if (this.f4Feito.get(slug) === diaF4) continue;
        if (!dentroDaJanela(moment.tz(this.relogio(), 'America/Sao_Paulo').hours(), this.config.janela)) break;
        try {
          await this.processarF4(slug);
          this.f4Feito.set(slug, diaF4);
        } catch {
          // já registrado em processarF4(); tenta de novo no próximo ciclo
        }
      }
      // PII depois das estadias de TODAS as unidades (não disputa com elas), uma vez por noite.
      if (this.config.pii && this.destinoPii) {
        const diaSp = moment.tz(agoraMs, 'America/Sao_Paulo').format('YYYY-MM-DD');
        for (const slug of this.config.pii.unidades) {
          if (this.piiFeito.get(slug) === diaSp) continue;
          if (!dentroDaJanela(moment.tz(this.relogio(), 'America/Sao_Paulo').hours(), this.config.janela)) break;
          try {
            if (await this.processarPii(slug, agoraMs)) this.piiFeito.set(slug, diaSp);
          } catch {
            // já registrado em processarPii(); tenta de novo no próximo ciclo
          }
        }
      }
    } finally {
      this.rodando = false;
    }
  }

  /** Histórico em blocos e, em dia, o incremental da noite. */
  async processarUnidade(slug: string, agoraMs: number): Promise<void> {
    const un = unidadeCrm(slug);
    const diaSp = moment.tz(agoraMs, 'America/Sao_Paulo').format('YYYY-MM-DD');
    const agoraLocal = moment.tz(agoraMs, un.fuso).format(FMT);
    const limiteAtraso = somar(agoraLocal, -CRM_ETL_ATRASO_BACKFILL_DIAS, 'days');

    let marca = await this.destino!.marcaDagua(slug);
    while (marca === null || marca < limiteAtraso) {
      // O histórico para quando a janela da madrugada acaba; continua na próxima noite.
      if (!dentroDaJanela(moment.tz(this.relogio(), 'America/Sao_Paulo').hours(), this.config.janela)) return;
      const desde = marca ?? `${this.config.backfillDesde}T00:00:00.000`;
      const fimBloco = somar(desde, 1, 'months');
      const ate = fimBloco < agoraLocal ? fimBloco : agoraLocal;
      await this.executar(slug, 'backfill', desde, ate);
      marca = ate;
    }
    if (this.incrementalFeito.get(slug) === diaSp) return;
    await this.executar(slug, 'incremental', somar(marca, -this.config.reprocessarDias, 'days'), agoraLocal);
    this.incrementalFeito.set(slug, diaSp);
  }

  /**
   * Relê SÓ as reservas da unidade criadas ou com início desde
   * CRM_ETL_RECARGA_RESERVAS_DESDE até agora e faz upsert em raw.reservas, sem
   * linha em etl_runs. Retorna false (sem ler nada) enquanto as colunas novas
   * não existirem no destino ou a lista de campanhas (cupom_codigo) não estiver
   * disponível. Log só com contagens.
   */
  async recarregarReservas(slug: string, agoraMs: number): Promise<boolean> {
    const ausentes = await this.destino!.colunasAusentes('reservas');
    if (ausentes.length) {
      if (!this.recargaAvisada) this.logger.warn(`crm_etl.recarga_reservas aguardando colunas=${ausentes.join(',')}`);
      this.recargaAvisada = true;
      return false;
    }
    // Sem a lista, a recarga seria dada como feita sem os cupons.
    const cupons = await this.cuponsDe();
    if (!cupons) return false;
    const desde = `${this.config.recargaReservasDesde}T00:00:00.000`;
    const ate = moment.tz(agoraMs, unidadeCrm(slug).fuso).format(FMT);
    const t0 = Date.now();
    try {
      const r = await this.lerEGravarReservas(slug, desde, ate, false, cupons);
      this.logger.log(
        `crm_etl.recarga_reservas unidade=${slug} desde=${desde} ate=${ate} reservas=${r.reservas}${r.cupons} ms=${Date.now() - t0}`,
      );
      return true;
    } catch (e) {
      const err = e as { code?: string; name?: string };
      this.logger.error(
        `crm_etl.recarga_reservas.erro unidade=${slug} erro=${err.name ?? 'Error'}${err.code ? `:${err.code}` : ''}`,
      );
      throw e;
    }
  }

  /**
   * Lê SÓ as reservas criadas ou com início em [desde, ate) e faz upsert em
   * raw.reservas (sem etl_runs). Com `comPacotes` (intradia), lê também os
   * pacotes dessas reservas e os substitui na mesma transação (sem permissão
   * nas tabelas de pacote, não lê e nada é substituído).
   */
  private async lerEGravarReservas(
    slug: string,
    desde: string,
    ate: string,
    comPacotes: boolean,
    cuponsLidos?: ReadonlySet<string>,
  ): Promise<{ reservas: number; pacotes: number | null; clientes: number[]; excluidos: number; cupons: string }> {
    const tenant = getTenant(slug);
    if (!tenant) throw new Error(`crm_etl: unidade desconhecida ${slug}`);
    // LGPD: sem ler as exclusões, esta unidade não grava nesta execução.
    const excluidos = await this.excluidosDe(slug);
    const reservas = await this.pools.queryWithParams<LinhaReserva>(slug, SQL_RESERVAS, [[], desde, ate]);
    const pacotesReserva =
      comPacotes && reservas.length && (await this.capacidadesDe(slug)).pode_pacotes
        ? await this.pools.queryWithParams<LinhaPacoteReserva>(slug, SQL_PACOTES_RESERVA, [
            reservas.map((r) => Number(r.id_reserva)),
          ])
        : undefined;
    const lote = transformar({
      tenant,
      chave: this.config.chave!,
      estadias: [],
      pessoas: [],
      itens: [],
      reservas,
      tabelas: new Map(),
      pacotesReserva,
      excluidos,
      cupons: cuponsLidos ?? (await this.cuponsDe()),
    });
    const idsExcluidos = new Set(lote.idsExcluidos);
    const n = await this.destino!.gravarReservas(
      slug,
      lote.reservas,
      pacotesReserva ? { linhas: lote.reservasPacotes, idsReservas: lote.idsReservasComPacotes } : undefined,
    );
    return {
      reservas: n,
      pacotes: pacotesReserva ? lote.reservasPacotes.length : null,
      // Excluído (LGPD) não vai para a fila da carga sob demanda.
      clientes: reservas.filter((r) => !idsExcluidos.has(String(r.id_cliente))).map((r) => Number(r.id_cliente)),
      excluidos: idsExcluidos.size,
      cupons: contagemCupons(lote.reservas),
    };
  }

  /**
   * Carga INTRADIA de raw.reservas (fora da janela da madrugada), a cada
   * CRM_ETL_RESERVAS_INTERVALO_MIN. Uma de cada vez: nunca sobreposta a ela
   * mesma nem ao ETL da noite (a gravação ainda usa a trava por unidade do ETL).
   * Unidade que falhar é tentada de novo uma vez no fim da mesma carga; a
   * partir de CRM_ETL_RESERVAS_ALERTA_FALHAS falhas seguidas, o log diz ALERTA.
   * Passou do teto de tempo, as unidades que faltam ficam para a próxima.
   */
  async cicloReservas(agoraMs = this.relogio()): Promise<void> {
    const min = this.config.reservasIntervaloMin;
    if (!min || this.rodando || this.rodandoReservas || !this.destino || !this.config.ativo) return;
    if (dentroDaJanela(moment.tz(agoraMs, 'America/Sao_Paulo').hours(), this.config.janela)) return;
    if (this.ultimaReservas && agoraMs - this.ultimaReservas < min * 60_000) return;
    this.rodandoReservas = true;
    this.ultimaReservas = agoraMs;
    const t0 = this.relogio();
    try {
      let falharam: string[] = [];
      for (const tentativa of [1, 2]) {
        const fila = tentativa === 1 ? this.config.unidades : falharam;
        falharam = [];
        for (const slug of fila) {
          if (this.relogio() - t0 > CRM_ETL_RESERVAS_TETO_MS) {
            this.logger.warn(`crm_etl.reservas_intradia.teto unidade=${slug} (fica para a próxima)`);
            return;
          }
          if (!(await this.reservasIntradia(slug, agoraMs, tentativa))) falharam.push(slug);
        }
        if (!falharam.length) return;
      }
      for (const slug of falharam) {
        const n = (this.falhasReservas.get(slug) ?? 0) + 1;
        this.falhasReservas.set(slug, n);
        if (n >= CRM_ETL_RESERVAS_ALERTA_FALHAS)
          this.logger.error(`crm_etl.reservas_intradia.ALERTA unidade=${slug} falhas_seguidas=${n}`);
      }
    } finally {
      this.rodandoReservas = false;
    }
  }

  /** Uma unidade da carga intradia. Retorna false se falhou (já registrado no log). */
  private async reservasIntradia(slug: string, agoraMs: number, tentativa: number): Promise<boolean> {
    const agoraLocal = moment.tz(agoraMs, unidadeCrm(slug).fuso).format(FMT);
    const desde = somar(agoraLocal, -CRM_ETL_RESERVAS_PASSADO_DIAS, 'days');
    const ate = somar(agoraLocal, CRM_ETL_RESERVAS_FUTURO_DIAS, 'days');
    const t0 = Date.now();
    try {
      const r = await this.lerEGravarReservas(slug, desde, ate, true);
      this.falhasReservas.delete(slug);
      // Cliente novo de reserva futura: vai para a carga sob demanda (descarta quem já está no CRM).
      this.fila.enfileirar(slug, r.clientes);
      this.logger.log(
        `crm_etl.reservas_intradia unidade=${slug} reservas=${r.reservas} pacotes=${r.pacotes ?? 'sem_leitura'} excluidos_lgpd=${r.excluidos}${r.cupons} ms=${Date.now() - t0}`,
      );
      return true;
    } catch (e) {
      // Só a classe/código do erro: a mensagem do driver pode citar valores.
      const err = e as { code?: string; name?: string };
      const codigo = `${err.name ?? 'Error'}${err.code ? `:${err.code}` : ''}`;
      this.logger.warn(`crm_etl.reservas_intradia.erro unidade=${slug} tentativa=${tentativa} erro=${codigo}`);
      return false;
    }
  }

  /**
   * F4: (1) dia/mês do aniversário de TODOS os clientes da unidade com a data
   * (sincroniza raw.clientes: atualiza quem mudou, limpa quem perdeu); (2) foto
   * dos colaboradores (raw.colaboradores, só hashes). Cada parte só roda se a
   * migration do CRM já criou as colunas/tabela; antes disso, nada é lido.
   * Sem etl_runs; log só com contagens.
   */
  async processarF4(slug: string): Promise<void> {
    const pronto = await this.destino!.prontoF4();
    if (!pronto.nascimento && !pronto.colaboradores) return;
    const un = unidadeCrm(slug);
    const t0 = Date.now();
    const partes: string[] = [];
    try {
      if (pronto.nascimento) {
        // LGPD: excluído não tem o aniversário atualizado nem limpo (lê antes de tocar o Automo).
        const excluidos = await this.excluidosDe(slug);
        const lidas = await this.pools.queryWithParams<{
          id_cliente: string;
          mes_nascimento: number | null;
          dia_nascimento: number | null;
        }>(slug, SQL_NASCIMENTOS, []);
        const linhas: LinhaNascimento[] = [];
        for (const l of lidas) {
          if (excluidos.clientes.has(String(l.id_cliente))) continue;
          const dm = diaMes(l.mes_nascimento, l.dia_nascimento);
          if (dm.mes_nascimento != null && dm.dia_nascimento != null)
            linhas.push({ id_cliente: l.id_cliente, mes_nascimento: dm.mes_nascimento, dia_nascimento: dm.dia_nascimento });
        }
        const r = await this.destino!.sincronizarNascimentos(slug, linhas, excluidos.clientes);
        partes.push(`nascimentos=${linhas.length} atualizados=${r.atualizados} limpos=${r.limpos}`);
      }
      if (pronto.colaboradores) {
        const lidos = await this.pools.queryWithParams<LinhaColaborador>(slug, SQL_COLABORADORES, []);
        // Leitura vazia não "desliga" ninguém (proteção contra leitura parcial).
        if (!lidos.length) partes.push('colaboradores=0 (nada gravado)');
        else {
          const linhas = lidos.map((l) => colaboradorRaw(un, this.config.chave!, l));
          const r = await this.destino!.gravarColaboradores(slug, linhas);
          partes.push(
            `colaboradores=${r.gravados} ativos=${linhas.filter((l) => l.ativo).length} ` +
              `com_doc=${linhas.filter((l) => l.doc_hash).length} desativados=${r.desativados}`,
          );
        }
      }
      this.logger.log(`crm_etl.f4 unidade=${slug} ${partes.join(' ')} ms=${Date.now() - t0}`);
    } catch (e) {
      const err = e as { code?: string; name?: string };
      this.logger.error(`crm_etl.f4.erro unidade=${slug} erro=${err.name ?? 'Error'}${err.code ? `:${err.code}` : ''}`);
      throw e;
    }
  }

  /** Lê a janela de check-out [desde, ate) da unidade e grava no destino. */
  async executar(
    slug: string,
    modo: ExecucaoEtl['modo'],
    desde: string,
    ate: string,
  ): Promise<Contagens> {
    const tenant = getTenant(slug);
    if (!tenant) throw new Error(`crm_etl: unidade desconhecida ${slug}`);
    const exec: ExecucaoEtl = { id: crypto.randomUUID(), unidade: slug, modo, desde, ate, iniciadoEm: new Date() };
    // LGPD: sem ler as exclusões, esta unidade não grava nesta execução (as outras seguem).
    const excluidos = await this.excluidosDe(slug);
    const t0 = Date.now();
    try {
      const cap = await this.capacidadesDe(slug);
      const estadias = await this.pools.queryWithParams<LinhaEstadia>(slug, sqlEstadias(tenant.suiteCategoryIds), [
        desde,
        ate,
      ]);
      const ids = [...new Set(estadias.flatMap((e) => e.cadeia))].map(Number);
      const [pessoas, itens, tabelas] = ids.length
        ? await Promise.all([
            this.pools.queryWithParams<LinhaPessoa>(slug, sqlPessoas(cap.tem_ordem), [ids]),
            this.pools.queryWithParams<LinhaItem>(slug, SQL_ITENS, [ids]),
            cap.pode_tabela
              ? this.pools.queryWithParams<{ loc: string; tabela: string | null }>(slug, SQL_TABELA_PRECO, [ids])
              : Promise.resolve([]),
          ])
        : [[], [], []];
      const reservas = await this.pools.queryWithParams<LinhaReserva>(slug, SQL_RESERVAS, [ids, desde, ate]);
      // Pacotes das reservas do bloco; sem permissão nas tabelas, não lê (e nada é substituído).
      const pacotesReserva = !cap.pode_pacotes
        ? undefined
        : reservas.length
          ? await this.pools.queryWithParams<LinhaPacoteReserva>(slug, SQL_PACOTES_RESERVA, [
              reservas.map((r) => Number(r.id_reserva)),
            ])
          : [];
      const lote = transformar({
        tenant,
        chave: this.config.chave!,
        estadias,
        pessoas,
        itens,
        reservas,
        tabelas: new Map(tabelas.filter((x) => x.tabela).map((x) => [x.loc, x.tabela!])),
        generos: pessoas.length ? await this.dicionarioDe(slug) : undefined,
        pacotesReserva,
        excluidos,
        cupons: await this.cuponsDe(),
      });
      const contagens = await this.destino!.gravar(exec, lote);
      this.logger.log(
        `crm_etl.ok unidade=${slug} modo=${modo} desde=${desde} ate=${ate} ` +
          Object.entries(contagens)
            .map(([k, v]) => `${k}=${v}`)
            .join(' ') +
          contagemCupons(lote.reservas) +
          ` ms=${Date.now() - t0}`,
      );
      return contagens;
    } catch (e) {
      // Só a classe/código do erro: a mensagem do driver pode citar valores.
      const err = e as { code?: string; name?: string };
      const codigo = `${err.name ?? 'Error'}${err.code ? `:${err.code}` : ''}`;
      this.logger.error(`crm_etl.erro unidade=${slug} modo=${modo} desde=${desde} ate=${ate} erro=${codigo}`);
      await this.destino!.registrarErro(exec, codigo).catch(() => undefined);
      throw e;
    }
  }

  /**
   * Passada de PII da unidade (raw.clientes_pii): universo = raw.clientes da
   * unidade. 'completa' na 1ª vez, 'semanal' a cada 7 dias (regrava tudo) e
   * 'incremental' nas outras noites (só quem é novo, mudou de pessoa.versao ou
   * está com outra chave AES). Exclusões LGPD nunca são enviadas. Log e
   * raw.pii_runs só com contagens. Retorna false se as tabelas da M1 ainda não
   * existem (nada é gravado).
   */
  async processarPii(slug: string, agoraMs: number): Promise<boolean> {
    const pii = this.config.pii!;
    const destino = this.destinoPii!;
    if (!(await destino.pronto())) {
      const dia = moment.tz(agoraMs, 'America/Sao_Paulo').format('YYYY-MM-DD');
      if (this.piiSemTabelaAvisado !== dia) {
        this.logger.warn('crm_pii: raw.clientes_pii/raw.pii_runs ainda não existem (M1 do CRM); PII não roda');
        this.piiSemTabelaAvisado = dia;
      }
      return false;
    }
    const un = unidadeCrm(slug);
    const exec: ExecucaoPii = {
      id: crypto.randomUUID(),
      unidade: slug,
      modo: modoPii(await destino.ultimaCompletaOk(slug), agoraMs),
      iniciadoEm: new Date(),
      versaoJob: (process.env.RENDER_GIT_COMMIT ?? '').slice(0, 7) || null,
    };
    const t0 = Date.now();
    try {
      const [universo, estado, exclusoes] = await Promise.all([
        destino.universo(slug),
        destino.estado(slug),
        destino.exclusoes(slug),
      ]);
      const cont = contagensPiiVazias();
      const lotes: number[][] = [];
      for (let i = 0; i < universo.length; i += CRM_PII_LOTE_LEITURA)
        lotes.push(universo.slice(i, i + CRM_PII_LOTE_LEITURA).map(Number));

      // Grava lote a lote (memória baixa; o upsert é idempotente): se cair no
      // meio, a próxima tentativa refaz e só a linha ok do pii_runs fecha a passada.
      for (const ids of lotes) {
        const linhas: RawClientePii[] = [];
        let alvo = ids;
        if (exec.modo === 'incremental') {
          // Só a versão (barato); a identidade é lida só de quem mudou.
          const versoes = await this.pools.queryWithParams<{ id_cliente: string; id_pessoa: string | null; versao: number | null }>(
            slug,
            SQL_PII_VERSOES,
            [ids],
          );
          alvo = [];
          for (const v of versoes) {
            const atual = estado.get(v.id_cliente);
            const versao = v.versao == null ? null : Number(v.versao);
            if (!v.id_pessoa) cont.sem_pessoa++;
            else if (atual && atual.versao === versao && atual.keyId === pii.chave.id) cont.sem_mudanca++;
            else alvo.push(Number(v.id_cliente));
          }
          if (!alvo.length) continue;
        }
        const pessoas = await this.pools.queryWithParams<LinhaPessoaPii>(slug, SQL_PII_DADOS, [alvo]);
        for (const p of pessoas) {
          if (!p.id_pessoa) {
            cont.sem_pessoa++;
            continue;
          }
          if (excluido(p, un.pais, exclusoes, this.config.chave!.segredo)) {
            cont.excluidos_lgpd++;
            continue;
          }
          const l = linhaPii(slug, un.pais, { ...p, versao: p.versao == null ? null : Number(p.versao) }, {
            aes: pii.chave,
            hmac: this.config.chave!,
          });
          linhas.push(l);
          cont.pii_linhas++;
          if (l.doc_enc) cont.com_doc++;
          if (l.tel_enc) cont.com_tel++;
          if (l.email_enc) cont.com_email++;
        }
        await destino.gravarLinhas(slug, linhas);
      }
      await destino.registrarOk(exec, cont);
      this.logger.log(
        `crm_pii.ok unidade=${slug} modo=${exec.modo} universo=${universo.length} ` +
          Object.entries(cont)
            .map(([k, v]) => `${k}=${v}`)
            .join(' ') +
          ` ms=${Date.now() - t0}`,
      );
      return true;
    } catch (e) {
      // Só a classe/código do erro: a mensagem do driver pode citar valores.
      const err = e as { code?: string; name?: string };
      const codigo = `${err.name ?? 'Error'}${err.code ? `:${err.code}` : ''}`;
      this.logger.error(`crm_pii.erro unidade=${slug} modo=${exec.modo} erro=${codigo}`);
      await destino.registrarErro(exec, codigo).catch(() => undefined);
      throw e;
    }
  }

  /**
   * Códigos das campanhas, relidos a cada execução (pega campanha nova). Null =
   * não enviar cupom_codigo: coluna ainda não criada (nem consulta a lista) ou
   * lista vazia/ilegível. Nunca derruba a carga.
   */
  private async cuponsDe(): Promise<ReadonlySet<string> | null> {
    let motivo = 'lista_vazia';
    try {
      if ((await this.destino!.colunasAusentes('reservas')).includes('cupom_codigo')) return null;
      const cupons = listaCupons(await this.destino!.cuponsCampanha());
      if (cupons.size) return cupons;
    } catch (e) {
      const err = e as { code?: string; name?: string };
      motivo = `${err.name ?? 'Error'}${err.code ? `:${err.code}` : ''}`;
    }
    if (!this.cuponsAvisado) this.logger.warn(`crm_etl.cupons_indisponiveis (cupom_codigo não enviado) erro=${motivo}`);
    this.cuponsAvisado = true;
    return null;
  }

  /**
   * Excluídos (LGPD) da unidade. Falha ao ler = FAIL-CLOSED só da unidade: avisa
   * (sem dado pessoal) e propaga, e quem chamou não grava o lote; as outras
   * unidades seguem.
   */
  private async excluidosDe(slug: string): Promise<ExcluidosLgpd> {
    try {
      return await this.destino!.excluidosLgpd(slug);
    } catch (e) {
      const err = e as { code?: string; name?: string };
      this.logger.warn(
        `crm_etl.lgpd_indisponivel unidade=${slug} erro=${err.name ?? 'Error'}${err.code ? `:${err.code}` : ''}`,
      );
      throw e;
    }
  }

  /**
   * Dicionário 1º nome → gênero da unidade (A1), lido uma vez por dia: no
   * histórico em blocos, a mesma consulta agregada serve para todos os meses.
   * Só agregados por nome; fica só em memória.
   */
  private async dicionarioDe(slug: string): Promise<ReadonlyMap<string, Genero>> {
    const d = this.dicionarios.get(slug);
    if (d && Date.now() - d.em < CRM_ETL_DICIONARIO_TTL_MS) return d.dic;
    const linhas = await this.pools.query<{ nome: string; f: number; m: number }>(slug, SQL_DICIONARIO_NOMES);
    const dic = montarDicionario(linhas);
    this.dicionarios.set(slug, { em: Date.now(), dic });
    return dic;
  }

  private async capacidadesDe(slug: string) {
    let c = this.capacidades.get(slug);
    if (!c) {
      const [r] = await this.pools.query<{ tem_ordem: boolean; pode_tabela: boolean; pode_pacotes: boolean }>(
        slug,
        SQL_CAPACIDADES,
      );
      c = { tem_ordem: !!r?.tem_ordem, pode_tabela: !!r?.pode_tabela, pode_pacotes: !!r?.pode_pacotes };
      this.capacidades.set(slug, c);
    }
    return c;
  }
}
