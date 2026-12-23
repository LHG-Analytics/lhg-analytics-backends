/**
 * Destino do job do CRM. O Pg grava no Supabase do CRM; o de memória é o
 * destino FALSO dos testes (e do modo de conferência), com a MESMA semântica.
 *
 * Cada lote de uma unidade é UMA transação: as 6 tabelas e a linha de
 * etl_runs entram juntas ou nada entra — a marca d'água só avança com os
 * dados gravados.
 */
import { Pool } from 'pg';
import { lerExcluidosPg } from './crm-etl.lgpd';
import type { ExcluidosLgpd } from './crm-etl.lgpd';
import { LoteRaw, RawColaborador } from './crm-etl.transformar';
import { ORDEM_GRAVACAO, TABELAS_RAW, TabelaRaw } from './crm-etl.raw';

export interface ExecucaoEtl {
  id: string;
  unidade: string;
  modo: 'incremental' | 'backfill';
  /** Janela de check-out, hora local da unidade (sem fuso). */
  desde: string;
  ate: string;
  iniciadoEm: Date;
}

export type Contagens = Record<(typeof ORDEM_GRAVACAO)[number], number> & { excluidos_lgpd: number };

/** Aniversário de um cliente (só id interno + dia + mês). */
export interface LinhaNascimento {
  id_cliente: string;
  mes_nascimento: number;
  dia_nascimento: number;
}

/** Pacotes das reservas lidas: substitui os de `idsReservas` por `linhas`. */
export interface PacotesDasReservas {
  linhas: LoteRaw['reservasPacotes'];
  idsReservas: string[];
}

export interface DestinoCrm {
  /** `ate` da última execução ok da unidade (hora local), ou null se nunca rodou. */
  marcaDagua(unidade: string): Promise<string | null>;
  gravar(exec: ExecucaoEtl, lote: LoteRaw): Promise<Contagens>;
  /**
   * Recarga SÓ de raw.reservas (upsert), sem linha em etl_runs: não mexe na
   * marca d'água nem dispara o recálculo do CRM. Mesma trava da unidade.
   * Com `pacotes` (carga intradia), na MESMA transação substitui os pacotes
   * SÓ das reservas lidas (raw.reservas_pacotes; tabela ausente = pula).
   */
  gravarReservas(unidade: string, reservas: LoteRaw['reservas'], pacotes?: PacotesDasReservas): Promise<number>;
  /** Códigos de cupom das campanhas (view raw.cupons_campanha do CRM), como estão lá. */
  cuponsCampanha(): Promise<string[]>;
  /** Colunas OPCIONAIS da tabela que ainda não existem no destino. */
  colunasAusentes(tabela: keyof typeof TABELAS_RAW): Promise<string[]>;
  /** F4: as colunas do aniversário e a tabela de colaboradores já existem no destino? */
  prontoF4(): Promise<{ nascimento: boolean; colaboradores: boolean }>;
  /**
   * F4: dia/mês do aniversário de TODOS os clientes da unidade que têm a data.
   * Só atualiza quem já está em raw.clientes (e mudou); limpa quem perdeu a
   * data. Sem linha em etl_runs. Mesma trava da unidade.
   */
  sincronizarNascimentos(
    unidade: string,
    linhas: LinhaNascimento[],
    /** LGPD: ids de cliente que não são atualizados nem limpos. */
    excluidos?: ReadonlySet<string>,
  ): Promise<{ atualizados: number; limpos: number }>;
  /** F4: foto completa dos colaboradores da unidade (upsert); quem sumiu vira ativo = false. */
  gravarColaboradores(unidade: string, linhas: RawColaborador[]): Promise<{ gravados: number; desativados: number }>;
  registrarErro(exec: ExecucaoEtl, erro: string): Promise<void>;
  /** LGPD: os excluídos da unidade (raw.lgpd_exclusoes + clientes.excluido_lgpd_em). Erro = fail-closed. */
  excluidosLgpd(unidade: string): Promise<ExcluidosLgpd>;
  fechar(): Promise<void>;
}

export const contar = (lote: LoteRaw): Contagens => ({
  estadias: lote.estadias.length,
  clientes: lote.clientes.length,
  pessoas: lote.pessoas.length,
  itens: lote.itens.length,
  pacotes: lote.pacotes.length,
  reservas: lote.reservas.length,
  reservasPacotes: lote.reservasPacotes.length,
  excluidos_lgpd: lote.idsExcluidos.length,
});

const LOTE_SQL = 1000;

/** A tabela só com as colunas que existem no destino (as opcionais ausentes saem). */
export function semAusentes(t: TabelaRaw, ausentes: ReadonlySet<string>): TabelaRaw {
  return ausentes.size ? { ...t, colunas: t.colunas.filter((c) => !ausentes.has(c.nome)) } : t;
}

/** Colunas que ficam fora desta gravação: as ausentes no destino e as `soSeEnviada` que as linhas não trazem. */
function foraDaGravacao(t: TabelaRaw, linhas: object[], ausentes: ReadonlySet<string>): ReadonlySet<string> {
  const naoEnviadas = t.colunas.filter((c) => c.soSeEnviada && !linhas.some((l) => c.nome in l)).map((c) => c.nome);
  return new Set([...ausentes, ...naoEnviadas]);
}

/**
 * Conexão com o CRM. Com o certificado raiz (CRM_ETL_DB_CA), o servidor é
 * VERIFICADO (cadeia + nome do host): os parâmetros de SSL da URL saem, porque
 * o driver (pg 8.x) os aplicaria por cima do `ssl` explícito. Sem o
 * certificado, vale a URL como está (ex.: sslmode=require&uselibpqcompat=true:
 * criptografa sem verificar, como o libpq).
 */
export function opcoesConexao(url: string, ca: string | null): { connectionString: string; ssl?: object } {
  if (!ca) return { connectionString: url };
  const u = new URL(url);
  for (const p of ['sslmode', 'uselibpqcompat', 'sslrootcert', 'sslcert', 'sslkey', 'ssl']) u.searchParams.delete(p);
  return { connectionString: u.toString(), ssl: { ca, rejectUnauthorized: true, servername: u.hostname } };
}

/**
 * INSERT … SELECT FROM jsonb_to_recordset: um parâmetro por bloco, sem limite
 * de parâmetros. O MESMO SQL do ETL da noite e da carga sob demanda.
 */
export function sqlUpsertRaw(schema: string, t: TabelaRaw): string {
  const tab = `"${schema}"."${t.nome}"`;
  const cols = t.colunas.map((c) => c.nome);
  const tipos = t.colunas.map((c) => `${c.nome} ${c.tipo}`).join(', ');
  const set = t.colunas
    .filter((c) => !t.chave.includes(c.nome))
    .map((c) =>
      c.manterSeNulo ? `${c.nome} = COALESCE(EXCLUDED.${c.nome}, ${tab}.${c.nome})` : `${c.nome} = EXCLUDED.${c.nome}`,
    );
  set.push('atualizado_em = now()');
  return (
    `INSERT INTO ${tab} (${cols.join(', ')}) ` +
    `SELECT ${cols.join(', ')} FROM jsonb_to_recordset($1::jsonb) AS x(${tipos}) ` +
    `ON CONFLICT (${t.chave.join(', ')}) DO UPDATE SET ${set.join(', ')}`
  );
}

// ── Pg ─────────────────────────────────────────────────────────────────────
export class DestinoPg implements DestinoCrm {
  private pool: Pool;

  constructor(
    url: string,
    private readonly schema: string,
    ca: string | null = null,
  ) {
    this.pool = new Pool({ ...opcoesConexao(url, ca), max: 2, idleTimeoutMillis: 30000, connectionTimeoutMillis: 15000 });
    this.pool.on('error', () => undefined);
  }

  private t(nome: string) {
    return `"${this.schema}"."${nome}"`;
  }

  async marcaDagua(unidade: string): Promise<string | null> {
    const r = await this.pool.query(
      `SELECT to_char(max(ate), 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS ate FROM ${this.t('etl_runs')} WHERE unidade = $1 AND status = 'ok'`,
      [unidade],
    );
    return r.rows[0]?.ate ?? null;
  }

  private sqlUpsert(t: TabelaRaw): string {
    return sqlUpsertRaw(this.schema, t);
  }

  /** Opcionais da tabela que faltam no destino (information_schema: barato; nada se não houver opcionais). */
  private async ausentes(cli: { query: Pool['query'] }, t: TabelaRaw): Promise<Set<string>> {
    const opc = t.colunas.filter((c) => c.opcional).map((c) => c.nome);
    if (!opc.length) return new Set();
    const r = await cli.query(
      `SELECT column_name FROM information_schema.columns ` +
        `WHERE table_schema = $1 AND table_name = $2 AND column_name = ANY($3::text[])`,
      [this.schema, t.nome, opc],
    );
    const tem = new Set(r.rows.map((x: { column_name: string }) => x.column_name));
    return new Set(opc.filter((n) => !tem.has(n)));
  }

  async colunasAusentes(tabela: keyof typeof TABELAS_RAW): Promise<string[]> {
    return [...(await this.ausentes(this.pool, TABELAS_RAW[tabela]))];
  }

  /** Fora de transação (pool em modo transação: nada de SET de sessão). */
  async cuponsCampanha(): Promise<string[]> {
    const r = await this.pool.query(`SELECT codigo FROM ${this.t('cupons_campanha')}`);
    return r.rows.map((x: { codigo: string }) => x.codigo);
  }

  async gravarReservas(unidade: string, reservas: LoteRaw['reservas'], pacotes?: PacotesDasReservas): Promise<number> {
    const cli = await this.pool.connect();
    try {
      await cli.query('BEGIN');
      const trava = await cli.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok', [`crm_etl:${unidade}`]);
      if (!trava.rows[0]?.ok) throw new Error('crm_etl: outra gravação da unidade em andamento');
      const t = TABELAS_RAW.reservas;
      const sql = this.sqlUpsert(semAusentes(t, foraDaGravacao(t, reservas, await this.ausentes(cli, t))));
      for (let i = 0; i < reservas.length; i += LOTE_SQL) {
        await cli.query(sql, [JSON.stringify(reservas.slice(i, i + LOTE_SQL))]);
      }
      const tp = TABELAS_RAW.reservasPacotes;
      if (pacotes && pacotes.idsReservas.length && (await this.existe(cli, tp.nome))) {
        await cli.query(`DELETE FROM ${this.t(tp.nome)} WHERE unidade = $1 AND id_reserva = ANY($2::bigint[])`, [
          unidade,
          pacotes.idsReservas,
        ]);
        const sqlP = this.sqlUpsert(semAusentes(tp, await this.ausentes(cli, tp)));
        for (let i = 0; i < pacotes.linhas.length; i += LOTE_SQL) {
          await cli.query(sqlP, [JSON.stringify(pacotes.linhas.slice(i, i + LOTE_SQL))]);
        }
      }
      await cli.query('COMMIT');
      return reservas.length;
    } catch (e) {
      await cli.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      cli.release();
    }
  }

  async prontoF4(): Promise<{ nascimento: boolean; colaboradores: boolean }> {
    const ausentes = await this.ausentes(this.pool, TABELAS_RAW.clientes);
    return {
      nascimento: !ausentes.has('mes_nascimento') && !ausentes.has('dia_nascimento'),
      colaboradores: await this.existe(this.pool, TABELAS_RAW.colaboradores.nome),
    };
  }

  /** Uma transação com a trava da unidade (a mesma do ETL e da recarga). */
  private async comTrava<T>(unidade: string, f: (cli: { query: Pool['query'] }) => Promise<T>): Promise<T> {
    const cli = await this.pool.connect();
    try {
      await cli.query('BEGIN');
      const trava = await cli.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok', [`crm_etl:${unidade}`]);
      if (!trava.rows[0]?.ok) throw new Error('crm_etl: outra gravação da unidade em andamento');
      const r = await f(cli);
      await cli.query('COMMIT');
      return r;
    } catch (e) {
      await cli.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      cli.release();
    }
  }

  async excluidosLgpd(unidade: string): Promise<ExcluidosLgpd> {
    return lerExcluidosPg(this.pool, this.schema, unidade);
  }

  async sincronizarNascimentos(
    unidade: string,
    linhas: LinhaNascimento[],
    excluidos: ReadonlySet<string> = new Set(),
  ): Promise<{ atualizados: number; limpos: number }> {
    const tab = this.t('clientes');
    const ids = [...excluidos];
    return this.comTrava(unidade, async (cli) => {
      let atualizados = 0;
      for (let i = 0; i < linhas.length; i += LOTE_SQL * 5) {
        const r = await cli.query(
          `UPDATE ${tab} c SET mes_nascimento = v.mes_nascimento, dia_nascimento = v.dia_nascimento, atualizado_em = now()
           FROM jsonb_to_recordset($2::jsonb) AS v(id_cliente bigint, mes_nascimento smallint, dia_nascimento smallint)
           WHERE c.unidade = $1 AND c.id_cliente = v.id_cliente AND NOT (c.id_cliente = ANY($3::bigint[]))
             AND (c.mes_nascimento, c.dia_nascimento) IS DISTINCT FROM (v.mes_nascimento, v.dia_nascimento)`,
          [unidade, JSON.stringify(linhas.slice(i, i + LOTE_SQL * 5)), ids],
        );
        atualizados += r.rowCount ?? 0;
      }
      const limpos = await cli.query(
        `UPDATE ${tab} SET mes_nascimento = NULL, dia_nascimento = NULL, atualizado_em = now()
         WHERE unidade = $1 AND (mes_nascimento IS NOT NULL OR dia_nascimento IS NOT NULL)
           AND NOT (id_cliente = ANY($2::bigint[])) AND NOT (id_cliente = ANY($3::bigint[]))`,
        [unidade, linhas.map((l) => l.id_cliente), ids],
      );
      return { atualizados, limpos: limpos.rowCount ?? 0 };
    });
  }

  async gravarColaboradores(unidade: string, linhas: RawColaborador[]): Promise<{ gravados: number; desativados: number }> {
    const t = TABELAS_RAW.colaboradores;
    return this.comTrava(unidade, async (cli) => {
      const sql = this.sqlUpsert(t);
      for (let i = 0; i < linhas.length; i += LOTE_SQL) {
        await cli.query(sql, [JSON.stringify(linhas.slice(i, i + LOTE_SQL))]);
      }
      const r = await cli.query(
        `UPDATE ${this.t(t.nome)} SET ativo = false, desligado_em = COALESCE(desligado_em, current_date), atualizado_em = now()
         WHERE unidade = $1 AND ativo AND NOT (id_colaborador = ANY($2::bigint[]))`,
        [unidade, linhas.map((l) => l.id_colaborador)],
      );
      return { gravados: linhas.length, desativados: r.rowCount ?? 0 };
    });
  }

  /** A tabela existe no schema de destino? (to_regclass: barato, sem erro se não existir) */
  private async existe(cli: { query: Pool['query'] }, nome: string): Promise<boolean> {
    const r = await cli.query('SELECT to_regclass($1) IS NOT NULL AS ok', [`${this.schema}.${nome}`]);
    return !!r.rows[0]?.ok;
  }

  async gravar(exec: ExecucaoEtl, lote: LoteRaw): Promise<Contagens> {
    const cli = await this.pool.connect();
    try {
      await cli.query('BEGIN');
      // Um gravador por unidade de cada vez (outra instância ou execução manual).
      const trava = await cli.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok', [`crm_etl:${exec.unidade}`]);
      if (!trava.rows[0]?.ok) throw new Error('crm_etl: outra gravação da unidade em andamento');

      const ids = lote.estadias.map((e) => e.id_estadia);
      for (const k of ORDEM_GRAVACAO) {
        const t = TABELAS_RAW[k];
        const linhas = lote[k] as object[];
        // Tabela nova ainda não criada pela migration do CRM: pula só ela.
        if (t.opcional && !(await this.existe(cli, t.nome))) continue;
        if (t.modo === 'filhos' && ids.length) {
          await cli.query(`DELETE FROM ${this.t(t.nome)} WHERE unidade = $1 AND id_estadia = ANY($2::bigint[])`, [
            exec.unidade,
            ids,
          ]);
        }
        // Só as reservas cujos pacotes foram LIDOS neste bloco (sem leitura, não apaga nada).
        if (t.modo === 'porReserva' && lote.idsReservasComPacotes.length) {
          await cli.query(`DELETE FROM ${this.t(t.nome)} WHERE unidade = $1 AND id_reserva = ANY($2::bigint[])`, [
            exec.unidade,
            lote.idsReservasComPacotes,
          ]);
        }
        // Coluna nova ainda não criada pela migration do CRM: grava sem ela.
        const sql = this.sqlUpsert(semAusentes(t, foraDaGravacao(t, linhas, await this.ausentes(cli, t))));
        for (let i = 0; i < linhas.length; i += LOTE_SQL) {
          await cli.query(sql, [JSON.stringify(linhas.slice(i, i + LOTE_SQL))]);
        }
      }
      const contagens = contar(lote);
      await cli.query(
        `INSERT INTO ${this.t('etl_runs')} (id, unidade, modo, desde, ate, iniciado_em, terminado_em, status, contagens, checksums)
         VALUES ($1, $2, $3, $4::timestamp, $5::timestamp, $6, now(), 'ok', $7::jsonb, $8::jsonb)`,
        [
          exec.id,
          exec.unidade,
          exec.modo,
          exec.desde,
          exec.ate,
          exec.iniciadoEm,
          JSON.stringify(contagens),
          JSON.stringify(lote.checksums),
        ],
      );
      await cli.query('COMMIT');
      return contagens;
    } catch (e) {
      await cli.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      cli.release();
    }
  }

  async registrarErro(exec: ExecucaoEtl, erro: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.t('etl_runs')} (id, unidade, modo, desde, ate, iniciado_em, terminado_em, status, erro)
       VALUES ($1, $2, $3, $4::timestamp, $5::timestamp, $6, now(), 'erro', $7)`,
      [exec.id, exec.unidade, exec.modo, exec.desde, exec.ate, exec.iniciadoEm, erro.slice(0, 200)],
    );
  }

  async fechar(): Promise<void> {
    await this.pool.end();
  }
}

// ── Memória (destino falso) ────────────────────────────────────────────────
export interface RunMemoria extends ExecucaoEtl {
  status: 'ok' | 'erro';
  contagens?: Contagens;
  checksums?: LoteRaw['checksums'];
  erro?: string;
}

export class DestinoMemoria implements DestinoCrm {
  readonly tabelas = new Map<string, Map<string, Record<string, unknown>>>();
  readonly runs: RunMemoria[] = [];
  /** Para testar a atomicidade: falha a gravação da tabela com este nome. */
  falharEm: string | null = null;
  /** Colunas opcionais "ainda não criadas" no destino (simula a migration pendente). */
  semColunas = new Set<string>();

  linhas(nome: string): Record<string, unknown>[] {
    return [...(this.tabelas.get(nome)?.values() ?? [])];
  }

  async marcaDagua(unidade: string): Promise<string | null> {
    const ok = this.runs.filter((r) => r.unidade === unidade && r.status === 'ok').map((r) => r.ate);
    return ok.length ? ok.sort()[ok.length - 1] : null;
  }

  async gravar(exec: ExecucaoEtl, lote: LoteRaw): Promise<Contagens> {
    // Copia, grava na cópia e só troca no fim: tudo ou nada, como a transação do Pg.
    const copia = new Map([...this.tabelas].map(([k, v]) => [k, new Map(v)]));
    const ids = new Set(lote.estadias.map((e) => e.id_estadia));
    for (const k of ORDEM_GRAVACAO) {
      const t = TABELAS_RAW[k];
      if (this.falharEm === t.nome) throw new Error(`falha simulada em ${t.nome}`);
      const tab = copia.get(t.nome) ?? new Map<string, Record<string, unknown>>();
      if (t.modo === 'filhos') {
        for (const [chave, l] of tab) if (l.unidade === exec.unidade && ids.has(l.id_estadia as string)) tab.delete(chave);
      }
      if (t.modo === 'porReserva') {
        const rs = new Set(lote.idsReservasComPacotes);
        for (const [chave, l] of tab) if (l.unidade === exec.unidade && rs.has(l.id_reserva as string)) tab.delete(chave);
      }
      this.upsertMem(tab, t, lote[k] as unknown as Record<string, unknown>[]);
      copia.set(t.nome, tab);
    }
    for (const [k, v] of copia) this.tabelas.set(k, v);
    const contagens = contar(lote);
    this.runs.push({ ...exec, status: 'ok', contagens, checksums: lote.checksums });
    return contagens;
  }

  private upsertMem(tab: Map<string, Record<string, unknown>>, t: TabelaRaw, linhas: Record<string, unknown>[]) {
    const ausentes = t.colunas.filter((c) => c.opcional && this.semColunas.has(c.nome)).map((c) => c.nome);
    for (const linha of linhas) {
      const chave = t.chave.map((c) => String(linha[c])).join('|');
      const antes = tab.get(chave);
      const nova = { ...linha };
      for (const n of ausentes) delete nova[n];
      if (antes)
        for (const c of t.colunas) {
          const naoEnviada = c.soSeEnviada && !(c.nome in nova);
          if ((naoEnviada || (c.manterSeNulo && nova[c.nome] == null)) && c.nome in antes) nova[c.nome] = antes[c.nome];
        }
      tab.set(chave, nova);
    }
  }

  async gravarReservas(unidade: string, reservas: LoteRaw['reservas'], pacotes?: PacotesDasReservas): Promise<number> {
    const t = TABELAS_RAW.reservas;
    const tab = this.tabelas.get(t.nome) ?? new Map<string, Record<string, unknown>>();
    this.upsertMem(tab, t, reservas as unknown as Record<string, unknown>[]);
    this.tabelas.set(t.nome, tab);
    if (pacotes && pacotes.idsReservas.length) {
      const tp = TABELAS_RAW.reservasPacotes;
      const tabP = this.tabelas.get(tp.nome) ?? new Map<string, Record<string, unknown>>();
      const rs = new Set(pacotes.idsReservas);
      for (const [chave, l] of tabP) if (l.unidade === unidade && rs.has(l.id_reserva as string)) tabP.delete(chave);
      this.upsertMem(tabP, tp, pacotes.linhas as unknown as Record<string, unknown>[]);
      this.tabelas.set(tp.nome, tabP);
    }
    return reservas.length;
  }

  /** raw.cupons_campanha (testes): vazia = ainda não criada ou sem campanhas. */
  cupons: string[] = [];
  /** Simula falha ao ler a view (inexistente, sem permissão...). */
  falharCupons = false;
  leiturasCupons = 0;

  async cuponsCampanha(): Promise<string[]> {
    this.leiturasCupons++;
    if (this.falharCupons) throw Object.assign(new Error('cupons_campanha indisponível'), { code: '42P01' });
    return [...this.cupons];
  }

  async colunasAusentes(tabela: keyof typeof TABELAS_RAW): Promise<string[]> {
    return TABELAS_RAW[tabela].colunas.filter((c) => c.opcional && this.semColunas.has(c.nome)).map((c) => c.nome);
  }

  /** Tabelas opcionais "ainda não criadas" (simula a migration pendente). */
  semTabelas = new Set<string>();

  async prontoF4(): Promise<{ nascimento: boolean; colaboradores: boolean }> {
    return {
      nascimento: !this.semColunas.has('mes_nascimento') && !this.semColunas.has('dia_nascimento'),
      colaboradores: !this.semTabelas.has('colaboradores'),
    };
  }

  /** LGPD (testes): linhas de raw.lgpd_exclusoes. */
  readonly exclusoesLgpd: { unidade: string | null; id_cliente: string | null; doc_hash: string | null }[] = [];
  /** Simula a coluna clientes.excluido_lgpd_em ausente (42703 = fonte ignorada). */
  semColunaExcluido = false;
  /** Simula falha ao ler as exclusões (tabela inexistente, permissão...). */
  falharExclusoes = false;

  async excluidosLgpd(unidade: string): Promise<ExcluidosLgpd> {
    if (this.falharExclusoes) throw Object.assign(new Error('lgpd_exclusoes indisponível'), { code: '42P01' });
    const ex: ExcluidosLgpd = { clientes: new Set(), docHashes: new Set() };
    for (const x of this.exclusoesLgpd) {
      if (x.unidade !== unidade && !(x.unidade === null && x.doc_hash)) continue;
      if (x.doc_hash) ex.docHashes.add(x.doc_hash);
      else if (x.id_cliente) ex.clientes.add(x.id_cliente);
    }
    if (!this.semColunaExcluido)
      for (const c of this.tabelas.get('clientes')?.values() ?? [])
        if (c.unidade === unidade && c.excluido_lgpd_em != null) ex.clientes.add(String(c.id_cliente));
    return ex;
  }

  async sincronizarNascimentos(
    unidade: string,
    linhas: LinhaNascimento[],
    excluidos: ReadonlySet<string> = new Set(),
  ): Promise<{ atualizados: number; limpos: number }> {
    const tab = this.tabelas.get('clientes') ?? new Map<string, Record<string, unknown>>();
    const por = new Map(linhas.map((l) => [l.id_cliente, l]));
    let atualizados = 0;
    let limpos = 0;
    for (const c of tab.values()) {
      if (c.unidade !== unidade || excluidos.has(String(c.id_cliente))) continue;
      const v = por.get(String(c.id_cliente));
      if (v) {
        if (c.mes_nascimento !== v.mes_nascimento || c.dia_nascimento !== v.dia_nascimento) {
          c.mes_nascimento = v.mes_nascimento;
          c.dia_nascimento = v.dia_nascimento;
          atualizados++;
        }
      } else if (c.mes_nascimento != null || c.dia_nascimento != null) {
        c.mes_nascimento = null;
        c.dia_nascimento = null;
        limpos++;
      }
    }
    return { atualizados, limpos };
  }

  async gravarColaboradores(unidade: string, linhas: RawColaborador[]): Promise<{ gravados: number; desativados: number }> {
    const t = TABELAS_RAW.colaboradores;
    const tab = this.tabelas.get(t.nome) ?? new Map<string, Record<string, unknown>>();
    this.upsertMem(tab, t, linhas as unknown as Record<string, unknown>[]);
    const ids = new Set(linhas.map((l) => l.id_colaborador));
    let desativados = 0;
    for (const l of tab.values()) {
      if (l.unidade === unidade && l.ativo && !ids.has(String(l.id_colaborador))) {
        l.ativo = false;
        l.desligado_em ??= new Date().toISOString().slice(0, 10);
        desativados++;
      }
    }
    this.tabelas.set(t.nome, tab);
    return { gravados: linhas.length, desativados };
  }

  async registrarErro(exec: ExecucaoEtl, erro: string): Promise<void> {
    this.runs.push({ ...exec, status: 'erro', erro });
  }

  async fechar(): Promise<void> {}
}
