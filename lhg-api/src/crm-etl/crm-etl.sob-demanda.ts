/**
 * Carga SOB DEMANDA de cliente novo no CRM (pedido do Danilo, contrato com o
 * LHG CRM em 08/12/2026).
 *
 * O coletor do mosaico enfileira os ids de cliente que aparecem nas estadias
 * em curso (titular e acompanhantes) e nas reservas do dia. A cada 60 s, FORA
 * da janela da madrugada (CRM_ETL_JANELA), este job pega até 50 ids por
 * unidade, descarta os que já estão em raw.clientes e carrega SÓ os novos:
 * raw.clientes (a mesma linha do ETL da noite) + raw.clientes_pii (a mesma
 * identidade cifrada da PII da noite), NA MESMA TRANSAÇÃO — o CRM nunca vê
 * cadastro sem identidade. Exclusões LGPD respeitadas (o excluído entra em
 * raw.clientes, como na noite, mas nunca em raw.clientes_pii).
 *
 * Mesmas funções, chaves (CRM_DOC_HMAC_KEYS, CRM_PII_KEYS) e SQL do ETL/PII.
 * Registro em raw.sob_demanda_runs só com contagens e a classe do erro.
 * 1 conexão do papel do ETL (crm_etl_lhg). Desligado por padrão:
 *
 *   CRM_SOB_DEMANDA            true = liga (exige o ETL e a PII configurados);
 *                              só nas unidades de CRM_PII_UNIDADES.
 *   CRM_SOB_DEMANDA_UNIDADES   opcional: restringe a carga a algumas unidades
 *                              (subconjunto de CRM_PII_UNIDADES; ausente = todas
 *                              as da PII). Não mexe na PII da noite.
 *
 * Nunca loga dado pessoal: só unidade, contagens e tempo.
 */
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import * as moment from 'moment-timezone';
import { Pool } from 'pg';
import { TenantPoolService } from '../database/tenant-pool.service';
import { CrmEtlConfig, dentroDaJanela, lerConfigCrmEtl } from './crm-etl.config';
import { opcoesConexao, semAusentes, sqlUpsertRaw } from './crm-etl.destino';
import { excluido, ExclusoesPii, linhaPii, RawClientePii } from './crm-etl.pii';
import { sqlsPii } from './crm-etl.pii-destino';
import { TABELAS_RAW } from './crm-etl.raw';
import { clienteRaw, RawCliente, unidadeCrm } from './crm-etl.transformar';

export const SOB_DEMANDA_INTERVALO_MS = 60_000;
const semOpcionais = (t: (typeof TABELAS_RAW)['clientes']) =>
  semAusentes(t, new Set(t.colunas.filter((c) => c.opcional).map((c) => c.nome)));
/** Máximo de ids por unidade em cada rodada (o resto fica para a próxima). */
export const SOB_DEMANDA_LOTE = 50;
/** Ids já confirmados no CRM guardados em memória (depois disso, recomeça). */
const MAX_CONHECIDOS = 50_000;

// ── Fila (o coletor enfileira; o job consome) ──────────────────────────────
export class FilaClientesNovos {
  /** Só enfileira com o job ligado (sem ele, o coletor não guarda nada). */
  ativa = false;
  private pendentes = new Map<string, Set<number>>();
  private conhecidos = new Map<string, Set<number>>();

  enfileirar(unidade: string, ids: Iterable<number | null | undefined>): void {
    if (!this.ativa) return;
    const conhecidos = this.conhecidos.get(unidade);
    let p = this.pendentes.get(unidade);
    for (const id of ids) {
      if (id == null || !Number.isSafeInteger(id) || id <= 0) continue;
      if (conhecidos?.has(id)) continue;
      if (!p) this.pendentes.set(unidade, (p = new Set()));
      p.add(id);
    }
  }

  /** Tira até n ids da unidade (em ordem de chegada). */
  tirar(unidade: string, n: number): number[] {
    const p = this.pendentes.get(unidade);
    if (!p?.size) return [];
    const ids = [...p].slice(0, n);
    for (const id of ids) p.delete(id);
    return ids;
  }

  /** A gravação falhou: os ids voltam para a próxima rodada. */
  devolver(unidade: string, ids: number[]): void {
    const ativa = this.ativa;
    this.ativa = true;
    this.enfileirar(unidade, ids);
    this.ativa = ativa;
  }

  /** Já estão no CRM (ou acabaram de ser gravados): não volta a perguntar. */
  conhecer(unidade: string, ids: Iterable<number>): void {
    let c = this.conhecidos.get(unidade);
    if (!c || c.size > MAX_CONHECIDOS) this.conhecidos.set(unidade, (c = new Set()));
    for (const id of ids) c.add(id);
  }

  tamanho(unidade: string): number {
    return this.pendentes.get(unidade)?.size ?? 0;
  }

  unidades(): string[] {
    return [...this.pendentes.keys()];
  }
}

/** A fila do processo (o coletor e o job rodam no mesmo lhg-api). */
export const filaClientesNovos = new FilaClientesNovos();

// ── Réplica: 1 consulta por lote, pela PK do cliente ───────────────────────
/**
 * Os mesmos campos do ETL (sqlPessoas) e da PII (SQL_PII_DADOS), por id de
 * cliente. nome e primeiro_nome ficam SÓ em memória (viram cifrado / gênero).
 * Nunca lê observação, RG, endereço/CEP nem a data de nascimento inteira.
 */
export const SQL_CLIENTES_POR_ID = `
SELECT cl.id::text AS id_cliente, pp.id_pessoa::text AS id_pessoa, p.versao,
       p.nome, split_part(trim(p.nome), ' ', 1) AS primeiro_nome, p.identificador AS doc,
       p.celular, p.telefone1, p.telefone2, p.email,
       nullif(upper(trim(p.sexo)), '') AS sexo,
       EXTRACT(YEAR FROM p.nascimento)::int AS ano_nascimento,
       to_char(cl.datacadastro AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS cadastro_em
FROM cliente cl
LEFT JOIN pessoapapel pp ON pp.id = cl.id
LEFT JOIN pessoa p ON p.id = pp.id_pessoa
WHERE cl.id = ANY($1::int[])`;

export interface LinhaClienteNovo {
  id_cliente: string;
  id_pessoa: string | null;
  versao: number | string | null;
  nome: string | null;
  primeiro_nome: string | null;
  doc: string | null;
  celular: string | null;
  telefone1: string | null;
  telefone2: string | null;
  email: string | null;
  sexo: string | null;
  ano_nascimento: number | null;
  cadastro_em: string | null;
}

export interface ContagensSobDemanda {
  pedidos: number;
  ja_existiam: number;
  nao_encontrados: number;
  clientes: number;
  pii: number;
  sem_pessoa: number;
  excluidos_lgpd: number;
}

export interface LoteSobDemanda {
  clientes: RawCliente[];
  pii: RawClientePii[];
  contagens: ContagensSobDemanda;
}

/** Monta o lote (função PURA): as mesmas linhas que o ETL e a PII da noite gravariam. */
export function montarLoteSobDemanda(
  slug: string,
  pedidos: number,
  jaExistiam: number,
  linhas: LinhaClienteNovo[],
  chaves: {
    hmac: { id: string; segredo: string };
    aes: { id: string; chave: Buffer };
  },
  exclusoes: ExclusoesPii,
): LoteSobDemanda {
  const un = unidadeCrm(slug);
  const contagens: ContagensSobDemanda = {
    pedidos,
    ja_existiam: jaExistiam,
    nao_encontrados: pedidos - jaExistiam - linhas.length,
    clientes: 0,
    pii: 0,
    sem_pessoa: 0,
    excluidos_lgpd: 0,
  };
  const clientes: RawCliente[] = [];
  const pii: RawClientePii[] = [];
  for (const l of linhas) {
    // Sem o dicionário de nomes (consulta agregada só de madrugada): gênero
    // pelo sexo do Automo; o ETL da noite completa (genero é COALESCE).
    clientes.push(clienteRaw(un, chaves.hmac, l));
    contagens.clientes++;
    if (!l.id_pessoa) {
      contagens.sem_pessoa++;
      continue;
    }
    const p = { ...l, versao: l.versao == null ? null : Number(l.versao) };
    if (excluido(p, un.pais, exclusoes, chaves.hmac.segredo)) {
      contagens.excluidos_lgpd++;
      continue;
    }
    pii.push(linhaPii(slug, un.pais, p, { aes: chaves.aes, hmac: chaves.hmac }));
    contagens.pii++;
  }
  return { clientes, pii, contagens };
}

// ── Destino ─────────────────────────────────────────────────────────────────
export interface DestinoSobDemanda {
  /** raw.sob_demanda_runs e raw.clientes_pii existem? Sem elas, não roda. */
  pronto(): Promise<boolean>;
  /** Dos ids pedidos, os que JÁ estão em raw.clientes da unidade. */
  existentes(unidade: string, ids: number[]): Promise<Set<number>>;
  exclusoes(unidade: string): Promise<ExclusoesPii>;
  /** raw.clientes + raw.clientes_pii + a linha ok do run, numa transação. */
  gravar(unidade: string, lote: LoteSobDemanda, iniciadoEm: Date): Promise<void>;
  registrarErro(
    unidade: string,
    iniciadoEm: Date,
    erro: string,
    contagens: Partial<ContagensSobDemanda>,
  ): Promise<void>;
  fechar(): Promise<void>;
}

export class DestinoSobDemandaPg implements DestinoSobDemanda {
  private pool: Pool;

  constructor(
    url: string,
    private readonly schema: string,
    ca: string | null = null,
  ) {
    // UMA conexão do crm_etl_lhg (limite 5: ETL 2 + PII 1 + esta 1); solta quando ociosa.
    this.pool = new Pool({
      ...opcoesConexao(url, ca),
      max: 1,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 15_000,
    });
    this.pool.on('error', () => undefined);
  }

  private t(nome: string) {
    return `"${this.schema}"."${nome}"`;
  }

  async pronto(): Promise<boolean> {
    const r = await this.pool.query(
      'SELECT to_regclass($1) IS NOT NULL AND to_regclass($2) IS NOT NULL AND to_regclass($3) IS NOT NULL AS ok',
      [`${this.schema}.sob_demanda_runs`, `${this.schema}.clientes_pii`, `${this.schema}.clientes`],
    );
    return !!r.rows[0]?.ok;
  }

  async existentes(unidade: string, ids: number[]): Promise<Set<number>> {
    const r = await this.pool.query(
      `SELECT id_cliente::text AS id FROM ${this.t('clientes')} WHERE unidade = $1 AND id_cliente = ANY($2::bigint[])`,
      [unidade, ids],
    );
    return new Set(r.rows.map(x => Number(x.id)));
  }

  async exclusoes(unidade: string): Promise<ExclusoesPii> {
    const r = await this.pool.query(
      `SELECT id_cliente::text AS id, doc_hash FROM ${this.t('lgpd_exclusoes')}
       WHERE unidade = $1 OR (unidade IS NULL AND doc_hash IS NOT NULL)`,
      [unidade],
    );
    const ex: ExclusoesPii = { clientes: new Set(), docHashes: new Set() };
    for (const x of r.rows) {
      if (x.doc_hash) ex.docHashes.add(x.doc_hash);
      else if (x.id) ex.clientes.add(x.id);
    }
    return ex;
  }

  async gravar(unidade: string, lote: LoteSobDemanda, iniciadoEm: Date): Promise<void> {
    if ([...lote.clientes, ...lote.pii].some(l => l.unidade !== unidade))
      throw new Error('crm_sob_demanda: linha de outra unidade no lote');
    const cli = await this.pool.connect();
    try {
      await cli.query('BEGIN');
      // Não disputa com o ETL nem com a PII da unidade (mesmas travas deles).
      const trava = await cli.query(
        'SELECT pg_try_advisory_xact_lock(hashtext($1)) AND pg_try_advisory_xact_lock(hashtext($2)) AS ok',
        [`crm_etl:${unidade}`, `crm_pii:${unidade}`],
      );
      if (!trava.rows[0]?.ok) throw new Error('crm_sob_demanda: ETL ou PII da unidade em andamento');
      // Sem as colunas opcionais (dia/mês do aniversário): a sincronização da noite as preenche,
      // e o job não depende da migration do CRM.
      if (lote.clientes.length)
        await cli.query(sqlUpsertRaw(this.schema, semOpcionais(TABELAS_RAW.clientes)), [JSON.stringify(lote.clientes)]);
      if (lote.pii.length) {
        const { apaga, insere } = sqlsPii(this.schema);
        await cli.query(apaga, [unidade, lote.pii.map(l => l.id_cliente)]);
        await cli.query(insere, [JSON.stringify(lote.pii)]);
      }
      await cli.query(
        `INSERT INTO ${this.t('sob_demanda_runs')} (unidade, iniciado_em, terminado_em, status, contagens)
         VALUES ($1, $2, now(), 'ok', $3::jsonb)`,
        [unidade, iniciadoEm, JSON.stringify(lote.contagens)],
      );
      await cli.query('COMMIT');
    } catch (e) {
      await cli.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      cli.release();
    }
  }

  async registrarErro(
    unidade: string,
    iniciadoEm: Date,
    erro: string,
    contagens: Partial<ContagensSobDemanda>,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.t('sob_demanda_runs')} (unidade, iniciado_em, terminado_em, status, contagens, erro)
       VALUES ($1, $2, now(), 'erro', $3::jsonb, $4)`,
      [unidade, iniciadoEm, JSON.stringify(contagens), erro.slice(0, 80)],
    );
  }

  async fechar(): Promise<void> {
    await this.pool.end();
  }
}

/** Destino FALSO (testes), com a mesma semântica. */
export class DestinoSobDemandaMemoria implements DestinoSobDemanda {
  readonly clientes = new Map<string, RawCliente>();
  readonly pii = new Map<string, RawClientePii>();
  readonly runs: {
    unidade: string;
    status: 'ok' | 'erro';
    contagens: object;
    erro?: string;
  }[] = [];
  exclusoesLgpd: ExclusoesPii = { clientes: new Set(), docHashes: new Set() };
  tabelas = true;
  falhar = false;

  async pronto() {
    return this.tabelas;
  }
  async existentes(unidade: string, ids: number[]) {
    return new Set(ids.filter(id => this.clientes.has(`${unidade}:${id}`)));
  }
  async exclusoes() {
    return this.exclusoesLgpd;
  }
  async gravar(unidade: string, lote: LoteSobDemanda) {
    if (this.falhar) throw Object.assign(new Error('destino fora'), { code: '08006' });
    for (const c of lote.clientes) this.clientes.set(`${unidade}:${c.id_cliente}`, c);
    for (const p of lote.pii) this.pii.set(`${unidade}:${p.id_cliente}`, p);
    this.runs.push({ unidade, status: 'ok', contagens: lote.contagens });
  }
  async registrarErro(unidade: string, _i: Date, erro: string, contagens: object) {
    this.runs.push({ unidade, status: 'erro', contagens, erro });
  }
  async fechar() {}
}

// ── Job ─────────────────────────────────────────────────────────────────────
export interface ConfigSobDemanda {
  ativo: boolean;
  motivo: string | null;
  /** Unidades em que roda (as da PII: cadastro e identidade sempre juntos). */
  unidades: string[];
}

export function lerConfigSobDemanda(env: NodeJS.ProcessEnv, etl: CrmEtlConfig): ConfigSobDemanda {
  let motivo: string | null = null;
  if (env.CRM_SOB_DEMANDA !== 'true') motivo = 'CRM_SOB_DEMANDA não é true';
  else if (!etl.ativo) motivo = `ETL desligado (${etl.motivo})`;
  else if (!etl.pii) motivo = `PII desligada (${etl.piiMotivo})`;
  const lista = (env.CRM_SOB_DEMANDA_UNIDADES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!motivo && lista.some((u) => !etl.pii!.unidades.includes(u)))
    motivo = 'CRM_SOB_DEMANDA_UNIDADES fora de CRM_PII_UNIDADES';
  return {
    ativo: motivo === null,
    motivo,
    unidades: motivo ? [] : lista.length ? [...new Set(lista)] : [...etl.pii!.unidades],
  };
}

/** Só a classe/código do erro: a mensagem do driver pode citar valores. */
function classe(e: unknown): string {
  const err = e as { code?: string; name?: string };
  return `${err?.name ?? 'Error'}${err?.code ? `:${err.code}` : ''}`.slice(0, 80);
}

@Injectable()
export class CrmSobDemandaService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('CrmSobDemanda');
  readonly etl: CrmEtlConfig;
  config: ConfigSobDemanda;
  destino: DestinoSobDemanda | null = null;
  fila: FilaClientesNovos = filaClientesNovos;
  private timer: NodeJS.Timeout | null = null;
  private rodando = false;
  private semTabelaAvisado: string | null = null;
  /** Unidades em falha: loga e registra só na TRANSIÇÃO (não a cada minuto). */
  private falhando = new Set<string>();
  /** Relógio (ms); trocado nos testes. */
  relogio: () => number = Date.now;
  /** Leitura na réplica (trocada nos testes). */
  leitor: (slug: string, ids: number[]) => Promise<LinhaClienteNovo[]>;

  constructor(private readonly pools: TenantPoolService) {
    this.etl = lerConfigCrmEtl();
    this.config = lerConfigSobDemanda(process.env, this.etl);
    this.leitor = (slug, ids) => this.pools.queryWithParams<LinhaClienteNovo>(slug, SQL_CLIENTES_POR_ID, [ids]);
  }

  onApplicationBootstrap() {
    if (!this.config.ativo) {
      this.logger.log(`crm_sob_demanda: desligado (${this.config.motivo})`);
      return;
    }
    this.destino ??= new DestinoSobDemandaPg(this.etl.urlDestino, this.etl.schema, this.etl.ca);
    this.fila.ativa = true;
    this.logger.log(
      `crm_sob_demanda: ATIVO a cada ${SOB_DEMANDA_INTERVALO_MS / 1000}s, até ${SOB_DEMANDA_LOTE} por unidade, ` +
        `unidades=${this.config.unidades.join(',')}, pausa na janela ${this.etl.janela.join('-')}h`,
    );
    this.timer = setInterval(() => void this.rodada(), SOB_DEMANDA_INTERVALO_MS);
    this.timer.unref();
  }

  async onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.fila.ativa = false;
    await this.destino?.fechar().catch(() => undefined);
  }

  /** Uma rodada: unidade a unidade (1 conexão), só as que têm fila. */
  async rodada(): Promise<void> {
    if (this.rodando || !this.config.ativo || !this.destino) return;
    // A madrugada é do ETL/PII: a fila espera (e eles carregam os mesmos clientes).
    if (dentroDaJanela(moment.tz(this.relogio(), 'America/Sao_Paulo').hours(), this.etl.janela)) return;
    if (!this.config.unidades.some(u => this.fila.tamanho(u))) return;
    this.rodando = true;
    try {
      if (!(await this.destino.pronto())) {
        const dia = moment.tz(this.relogio(), 'America/Sao_Paulo').format('YYYY-MM-DD');
        if (this.semTabelaAvisado !== dia) {
          this.logger.warn('crm_sob_demanda: raw.sob_demanda_runs ainda não existe (migration do CRM); não roda');
          this.semTabelaAvisado = dia;
        }
        return;
      }
      for (const slug of this.config.unidades) {
        try {
          await this.processar(slug);
        } catch {
          // já registrado; segue para a próxima unidade
        }
      }
    } catch (e) {
      this.logger.warn(`crm_sob_demanda.erro em=destino erro=${classe(e)}`);
    } finally {
      this.rodando = false;
    }
  }

  async processar(slug: string): Promise<ContagensSobDemanda | null> {
    const ids = this.fila.tirar(slug, SOB_DEMANDA_LOTE);
    if (!ids.length) return null;
    const destino = this.destino!;
    const iniciadoEm = new Date(this.relogio());
    const t0 = Date.now();
    let contagens: Partial<ContagensSobDemanda> = { pedidos: ids.length };
    try {
      const existem = await destino.existentes(slug, ids);
      const novos = ids.filter(id => !existem.has(id));
      this.fila.conhecer(slug, existem);
      if (!novos.length) return null; // nada novo: nenhuma gravação, nenhum run
      contagens = { ...contagens, ja_existiam: existem.size };
      const [linhas, exclusoes] = await Promise.all([this.leitor(slug, novos), destino.exclusoes(slug)]);
      const lote = montarLoteSobDemanda(
        slug,
        ids.length,
        existem.size,
        linhas,
        { hmac: this.etl.chave!, aes: this.etl.pii!.chave },
        exclusoes,
      );
      await destino.gravar(slug, lote, iniciadoEm);
      // Os não encontrados na réplica também não voltam (o ETL da noite resolve).
      this.fila.conhecer(slug, novos);
      if (this.falhando.delete(slug)) this.logger.log(`crm_sob_demanda.normalizou unidade=${slug}`);
      this.logger.log(
        `crm_sob_demanda.ok unidade=${slug} ` +
          Object.entries(lote.contagens)
            .map(([k, v]) => `${k}=${v}`)
            .join(' ') +
          ` ms=${Date.now() - t0}`,
      );
      return lote.contagens;
    } catch (e) {
      this.fila.devolver(slug, ids);
      const c = classe(e);
      if (!this.falhando.has(slug)) {
        this.falhando.add(slug);
        this.logger.warn(`crm_sob_demanda.erro unidade=${slug} erro=${c}`);
        await destino.registrarErro(slug, iniciadoEm, c, contagens).catch(() => undefined);
      }
      throw e;
    }
  }
}
