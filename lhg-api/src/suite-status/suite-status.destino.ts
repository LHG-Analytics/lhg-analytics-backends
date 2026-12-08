/**
 * Destino do coletor do mosaico no Supabase do CRM (schema ops). O Pg grava de
 * verdade; o de memória é o destino FALSO dos testes, com a MESMA semântica.
 *
 * Cada leitura de uma unidade é UMA transação (status, eventos, estadias em
 * curso e a linha de coleta entram juntos ou nada entra); se a gravação
 * falhar, o coletor não avança o estado em memória e tenta de novo na
 * próxima leitura.
 */
import { Pool } from 'pg';
import { opcoesConexao } from '../crm-etl/crm-etl.destino';
import {
  EstadoUnidade,
  Plano,
  RegistroColeta,
  RegistroEmCurso,
  RegistroEvento,
  RegistroReserva,
  RegistroStatus,
  estadoVazio,
  normalizarIds,
} from './suite-status.regras';

export interface DestinoSuites {
  /** O que já está gravado da unidade (para não regravar tudo depois de um restart). */
  carregar(
    unidade: string,
    comReservas?: boolean,
    comAcompanhantes?: boolean
  ): Promise<EstadoUnidade>;
  /**
   * O destino já tem a coluna estadia_em_curso.ids_acompanhantes? Sem ela o
   * coletor grava como antes (só o titular) e não quebra.
   */
  acompanhantes(): Promise<boolean>;
  gravar(unidade: string, plano: Plano, coleta: RegistroColeta): Promise<void>;
  /** Só a linha de coleta (leitura da réplica falhou). */
  gravarColeta(coleta: RegistroColeta): Promise<void>;
  fechar(): Promise<void>;
}

const COLS_STATUS = {
  unidade: 'text',
  id_apartamento: 'integer',
  suite: 'text',
  categoria_id: 'integer',
  categoria: 'text',
  estado: 'text',
  estado_desde: 'timestamptz',
  id_historico: 'bigint',
  id_apartamentostate: 'bigint',
  id_locacao: 'bigint',
  id_estadia: 'bigint',
  visto_em: 'timestamptz',
};
const COLS_EVENTO = {
  unidade: 'text',
  id_historico: 'bigint',
  inicio: 'timestamptz',
  fim: 'timestamptz',
  id_apartamento: 'integer',
  suite: 'text',
  categoria_id: 'integer',
  estado: 'text',
  id_apartamentostate: 'bigint',
  id_locacao: 'bigint',
  id_estadia: 'bigint',
};
const COLS_EM_CURSO = {
  unidade: 'text',
  id_locacao: 'bigint',
  id_estadia: 'bigint',
  id_apartamento: 'integer',
  id_cliente: 'bigint',
  inicio: 'timestamptz',
  fim: 'timestamptz',
  tipo_fim: 'text',
};
/** Com a coluna nova do CRM (ids de cliente da estadia, sem o titular). */
const COLS_EM_CURSO_ACOMP = {
  ...COLS_EM_CURSO,
  ids_acompanhantes: 'bigint[]',
};
/** Sem a coluna, o coletor volta a olhar de tempos em tempos (o CRM pode criá-la depois). */
const REVER_COLUNA_MS = 5 * 60_000;
const COLS_RESERVA = {
  unidade: 'text',
  id_reserva: 'bigint',
  id_apartamento_reservado: 'integer',
  categoria_id: 'integer',
  inicio_previsto: 'timestamptz',
  fim_previsto: 'timestamptz',
  periodo: 'text',
  origem: 'text',
  id_cliente: 'bigint',
  id_reserva_externa: 'text',
  cancelada_em: 'timestamptz',
  no_show: 'boolean',
  id_locacao: 'bigint',
  criada_em: 'timestamptz',
  versao: 'integer',
  visto_em: 'timestamptz',
};
const COLS_COLETA = {
  unidade: 'text',
  ultima_leitura_em: 'timestamptz',
  ultima_ok_em: 'timestamptz',
  ok: 'boolean',
  erro: 'text',
  replay_em: 'timestamptz',
  wal_em_dia: 'boolean',
  atraso_s: 'integer',
  suites: 'integer',
};

/** INSERT … SELECT FROM jsonb_to_recordset … ON CONFLICT: um parâmetro por bloco. */
export function sqlUpsert(
  tabela: string,
  cols: Record<string, string>,
  chave: string[],
  extraSet: string[] = [],
  setEspecial: Record<string, string> = {}
): string {
  const nomes = Object.keys(cols);
  const tipos = nomes.map(n => `${n} ${cols[n]}`).join(', ');
  const set = nomes
    .filter(n => !chave.includes(n))
    .map(n => `${n} = ${setEspecial[n] ?? `EXCLUDED.${n}`}`)
    .concat(extraSet);
  return (
    `INSERT INTO ${tabela} (${nomes.join(', ')}) ` +
    `SELECT ${nomes.join(', ')} FROM jsonb_to_recordset($1::jsonb) AS x(${tipos}) ` +
    `ON CONFLICT (${chave.join(', ')}) DO UPDATE SET ${set.join(', ')}`
  );
}

// ── Pg ─────────────────────────────────────────────────────────────────────
export class DestinoSuitesPg implements DestinoSuites {
  private pool: Pool;

  constructor(
    url: string,
    private readonly schema: string,
    ca: string | null = null
  ) {
    // UMA conexão: o role do CRM tem limite de 5 (ETL 2 + PII 1 + coletor 1).
    this.pool = new Pool({
      ...opcoesConexao(url, ca),
      max: 1,
      idleTimeoutMillis: 120_000,
      connectionTimeoutMillis: 10_000,
    });
    this.pool.on('error', () => undefined);
  }

  private t(nome: string) {
    return `"${this.schema}"."${nome}"`;
  }

  /** Coluna presente fica em cache; ausente é conferida de novo a cada 5 min. */
  private colunaAcomp: { tem: boolean; em: number } | null = null;

  async acompanhantes(): Promise<boolean> {
    const c = this.colunaAcomp;
    if (c && (c.tem || Date.now() - c.em < REVER_COLUNA_MS)) return c.tem;
    try {
      const r = await this.pool.query(
        `SELECT EXISTS (SELECT 1 FROM information_schema.columns
                        WHERE table_schema = $1 AND table_name = 'estadia_em_curso'
                          AND column_name = 'ids_acompanhantes') AS tem`,
        [this.schema]
      );
      this.colunaAcomp = { tem: r.rows[0]?.tem === true, em: Date.now() };
    } catch {
      // Falha na checagem (ex.: boot com o banco ocupado) NÃO vai para o
      // cache: vale o último resultado conhecido (ou "sem coluna" = grava como
      // antes) e a próxima rodada pergunta de novo.
      return c?.tem ?? false;
    }
    return this.colunaAcomp.tem;
  }

  async carregar(
    unidade: string,
    comReservas = false,
    comAcompanhantes = false
  ): Promise<EstadoUnidade> {
    const e = estadoVazio();
    const st = await this.pool.query(
      `SELECT unidade, id_apartamento, suite, categoria_id, categoria, estado,
              to_char(estado_desde AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS estado_desde,
              id_historico, id_apartamentostate, id_locacao, id_estadia,
              to_char(visto_em AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS visto_em
       FROM ${this.t('suite_status')} WHERE unidade = $1`,
      [unidade]
    );
    for (const r of st.rows) {
      const reg = normalizarStatus(r);
      e.status.set(reg.id_apartamento, reg);
    }
    // Abertos gravados = os que a próxima leitura precisa checar se fecharam.
    e.pendentes = [...e.status.values()].map(s => s.id_historico);
    const m = await this.pool.query(
      `SELECT max(id_historico)::text AS m FROM ${this.t('suite_evento')} WHERE unidade = $1`,
      [unidade]
    );
    e.marca = m.rows[0]?.m ? Number(m.rows[0].m) : null;
    const ec = await this.pool.query(
      `SELECT unidade, id_locacao, id_estadia, id_apartamento, id_cliente,
              ${comAcompanhantes ? 'ids_acompanhantes::text[] AS ids_acompanhantes,' : ''}
              to_char(inicio AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS inicio
       FROM ${this.t('estadia_em_curso')} WHERE unidade = $1 AND fim IS NULL`,
      [unidade]
    );
    for (const r of ec.rows) {
      const reg: RegistroEmCurso = {
        unidade: r.unidade,
        id_locacao: Number(r.id_locacao),
        id_estadia: r.id_estadia === null ? null : Number(r.id_estadia),
        id_apartamento: Number(r.id_apartamento),
        id_cliente: r.id_cliente === null ? null : Number(r.id_cliente),
        ids_acompanhantes: comAcompanhantes
          ? normalizarIds(r.ids_acompanhantes ?? null)
          : null,
        inicio: r.inicio,
        fim: null,
        tipo_fim: null,
      };
      e.emCurso.set(reg.id_locacao, reg);
    }
    // Só com SUITE_STATUS_RESERVAS: com a flag desligada a tabela nem é tocada.
    if (comReservas) {
      const utc = (c: string) =>
        `to_char(${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${c}`;
      const rs = await this.pool.query(
        `SELECT unidade, id_reserva, id_apartamento_reservado, categoria_id, ${utc('inicio_previsto')}, ${utc('fim_previsto')},
                periodo, origem, id_cliente, id_reserva_externa, ${utc('cancelada_em')}, no_show, id_locacao,
                ${utc('criada_em')}, versao, ${utc('visto_em')}
         FROM ${this.t('reserva_do_dia')}
         WHERE unidade = $1 AND inicio_previsto >= now() - interval '12 hours' AND inicio_previsto < now() + interval '24 hours'`,
        [unidade]
      );
      for (const r of rs.rows) {
        const reg = normalizarReserva(r);
        e.reservas.set(reg.id_reserva, reg);
      }
    }
    return e;
  }

  async gravar(
    unidade: string,
    plano: Plano,
    coleta: RegistroColeta
  ): Promise<void> {
    const cli = await this.pool.connect();
    try {
      await cli.query('BEGIN');
      const trava = await cli.query(
        'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok',
        [`suite_status:${unidade}`]
      );
      if (!trava.rows[0]?.ok)
        throw new Error('suite_status: outra gravação da unidade em andamento');
      if (plano.status.length) {
        await cli.query(
          sqlUpsert(this.t('suite_status'), COLS_STATUS, [
            'unidade',
            'id_apartamento',
          ]),
          [JSON.stringify(plano.status)]
        );
      }
      if (plano.remover.length) {
        await cli.query(
          `DELETE FROM ${this.t('suite_status')} WHERE unidade = $1 AND id_apartamento = ANY($2::int[])`,
          [unidade, plano.remover]
        );
      }
      if (plano.eventos.length) {
        await cli.query(
          sqlUpsert(
            this.t('suite_evento'),
            COLS_EVENTO,
            ['unidade', 'id_historico', 'inicio'],
            ['gravado_em = now()']
          ),
          [JSON.stringify(plano.eventos)]
        );
      }
      if (plano.emCurso.length) {
        // Sem a coluna no destino, o campo extra do JSON é ignorado (grava como antes).
        const cols = this.colunaAcomp?.tem
          ? COLS_EM_CURSO_ACOMP
          : COLS_EM_CURSO;
        await cli.query(
          sqlUpsert(
            this.t('estadia_em_curso'),
            cols,
            ['unidade', 'id_locacao'],
            ['gravado_em = now()']
          ),
          [JSON.stringify(plano.emCurso)]
        );
      }
      if (plano.reservas.length) {
        await cli.query(
          sqlUpsert(
            this.t('reserva_do_dia'),
            COLS_RESERVA,
            ['unidade', 'id_reserva'],
            ['gravado_em = now()']
          ),
          [JSON.stringify(plano.reservas)]
        );
      }
      await this.upsertColeta(cli, coleta);
      await cli.query('COMMIT');
    } catch (e) {
      await cli.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      cli.release();
    }
  }

  async gravarColeta(coleta: RegistroColeta): Promise<void> {
    await this.upsertColeta(this.pool, coleta);
  }

  private async upsertColeta(
    cli: { query: Pool['query'] },
    coleta: RegistroColeta
  ) {
    // Na falha, ultima_ok_em fica a da última leitura boa ("sem dados desde…").
    await cli.query(
      sqlUpsert(this.t('suite_coleta'), COLS_COLETA, ['unidade'], [], {
        ultima_ok_em: `COALESCE(EXCLUDED.ultima_ok_em, ${this.t('suite_coleta')}.ultima_ok_em)`,
      }),
      [JSON.stringify([coleta])]
    );
  }

  async fechar(): Promise<void> {
    await this.pool.end();
  }
}

function normalizarStatus(r: Record<string, unknown>): RegistroStatus {
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    unidade: String(r.unidade),
    id_apartamento: Number(r.id_apartamento),
    suite: String(r.suite),
    categoria_id: Number(r.categoria_id),
    categoria: String(r.categoria),
    estado: String(r.estado),
    estado_desde: String(r.estado_desde),
    id_historico: Number(r.id_historico),
    id_apartamentostate: Number(r.id_apartamentostate),
    id_locacao: n(r.id_locacao),
    id_estadia: n(r.id_estadia),
    visto_em: String(r.visto_em),
  };
}

function normalizarReserva(r: Record<string, unknown>): RegistroReserva {
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const t = (v: unknown) => (v === null || v === undefined ? null : String(v));
  return {
    unidade: String(r.unidade),
    id_reserva: Number(r.id_reserva),
    id_apartamento_reservado: n(r.id_apartamento_reservado),
    categoria_id: n(r.categoria_id),
    inicio_previsto: String(r.inicio_previsto),
    fim_previsto: t(r.fim_previsto),
    periodo: t(r.periodo),
    origem: String(r.origem),
    id_cliente: n(r.id_cliente),
    id_reserva_externa: t(r.id_reserva_externa),
    cancelada_em: t(r.cancelada_em),
    no_show: r.no_show === true,
    id_locacao: n(r.id_locacao),
    criada_em: t(r.criada_em),
    versao: n(r.versao),
    visto_em: String(r.visto_em),
  };
}

// ── Memória (testes) ─────────────────────────────────────────────────────────
export class DestinoSuitesMemoria implements DestinoSuites {
  status = new Map<string, RegistroStatus>();
  eventos = new Map<string, RegistroEvento>();
  emCurso = new Map<string, RegistroEmCurso>();
  reservas = new Map<string, RegistroReserva>();
  coleta = new Map<string, RegistroColeta>();
  gravacoes = 0;
  /** Os testes ligam para simular o CRM fora. */
  falhar = false;
  /** Os testes desligam para simular o destino ainda sem a coluna nova. */
  colunaAcompanhantes = true;

  async acompanhantes(): Promise<boolean> {
    return this.colunaAcompanhantes;
  }

  async carregar(
    unidade: string,
    comReservas = false,
    comAcompanhantes = false
  ): Promise<EstadoUnidade> {
    if (this.falhar) throw new Error('destino fora');
    const e = estadoVazio();
    for (const s of this.status.values())
      if (s.unidade === unidade) e.status.set(s.id_apartamento, { ...s });
    e.pendentes = [...e.status.values()].map(s => s.id_historico);
    const ids = [...this.eventos.values()]
      .filter(x => x.unidade === unidade)
      .map(x => x.id_historico);
    e.marca = ids.length ? Math.max(...ids) : null;
    for (const c of this.emCurso.values())
      if (c.unidade === unidade && c.fim === null)
        e.emCurso.set(c.id_locacao, {
          ...c,
          ids_acompanhantes: comAcompanhantes ? c.ids_acompanhantes : null,
        });
    if (comReservas)
      for (const r of this.reservas.values())
        if (r.unidade === unidade) e.reservas.set(r.id_reserva, { ...r });
    return e;
  }

  async gravar(
    unidade: string,
    plano: Plano,
    coleta: RegistroColeta
  ): Promise<void> {
    if (this.falhar) throw new Error('destino fora');
    this.gravacoes++;
    for (const s of plano.status)
      this.status.set(`${unidade}:${s.id_apartamento}`, { ...s });
    for (const id of plano.remover) this.status.delete(`${unidade}:${id}`);
    for (const ev of plano.eventos)
      this.eventos.set(`${unidade}:${ev.id_historico}:${ev.inicio}`, { ...ev });
    for (const c of plano.emCurso)
      this.emCurso.set(`${unidade}:${c.id_locacao}`, {
        ...c,
        // Sem a coluna, o que fica gravado é só o titular (como antes).
        ids_acompanhantes: this.colunaAcompanhantes
          ? c.ids_acompanhantes
          : null,
      });
    for (const r of plano.reservas)
      this.reservas.set(`${unidade}:${r.id_reserva}`, { ...r });
    await this.gravarColeta(coleta);
  }

  async gravarColeta(coleta: RegistroColeta): Promise<void> {
    if (this.falhar) throw new Error('destino fora');
    const antes = this.coleta.get(coleta.unidade);
    this.coleta.set(coleta.unidade, {
      ...coleta,
      ultima_ok_em: coleta.ultima_ok_em ?? antes?.ultima_ok_em ?? null,
    });
  }

  async fechar(): Promise<void> {}
}

/**
 * DDL SUGERIDO para o CRM (a migration oficial é do CRM, que particiona
 * suite_evento por mês em inicio — por isso inicio está na PK). Usado nos
 * testes contra um Postgres descartável.
 */
export function ddlOps(schema: string): string {
  const s = `"${schema}"`;
  return `
CREATE SCHEMA IF NOT EXISTS ${s};
CREATE TABLE IF NOT EXISTS ${s}.suite_status (
  unidade text NOT NULL, id_apartamento integer NOT NULL, suite text NOT NULL,
  categoria_id integer NOT NULL, categoria text NOT NULL, estado text NOT NULL,
  estado_desde timestamptz NOT NULL, id_historico bigint NOT NULL, id_apartamentostate bigint NOT NULL,
  id_locacao bigint, id_estadia bigint, visto_em timestamptz NOT NULL,
  PRIMARY KEY (unidade, id_apartamento)
);
CREATE TABLE IF NOT EXISTS ${s}.suite_evento (
  unidade text NOT NULL, id_historico bigint NOT NULL, inicio timestamptz NOT NULL, fim timestamptz,
  id_apartamento integer NOT NULL, suite text NOT NULL, categoria_id integer NOT NULL, estado text NOT NULL,
  id_apartamentostate bigint NOT NULL, id_locacao bigint, id_estadia bigint,
  gravado_em timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (unidade, id_historico, inicio)
);
CREATE TABLE IF NOT EXISTS ${s}.estadia_em_curso (
  unidade text NOT NULL, id_locacao bigint NOT NULL, id_estadia bigint, id_apartamento integer NOT NULL,
  id_cliente bigint, ids_acompanhantes bigint[], inicio timestamptz NOT NULL, fim timestamptz, tipo_fim text,
  gravado_em timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (unidade, id_locacao)
);
CREATE TABLE IF NOT EXISTS ${s}.reserva_do_dia (
  unidade text NOT NULL, id_reserva bigint NOT NULL, id_apartamento_reservado integer, categoria_id integer,
  inicio_previsto timestamptz NOT NULL, fim_previsto timestamptz, periodo text, origem text NOT NULL,
  id_cliente bigint, id_reserva_externa text, cancelada_em timestamptz, no_show boolean NOT NULL DEFAULT false,
  id_locacao bigint, criada_em timestamptz, versao integer, visto_em timestamptz NOT NULL,
  gravado_em timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (unidade, id_reserva)
);
CREATE TABLE IF NOT EXISTS ${s}.suite_coleta (
  unidade text PRIMARY KEY, ultima_leitura_em timestamptz NOT NULL, ultima_ok_em timestamptz,
  ok boolean NOT NULL, erro text, replay_em timestamptz, wal_em_dia boolean, atraso_s integer, suites integer
);`;
}
