/**
 * Destino da PII (raw.clientes_pii + raw.pii_runs, criadas pela M1 do CRM).
 * O Pg grava no Supabase do CRM; o de memória é o destino FALSO dos testes,
 * com a mesma semântica. O job NÃO lê cifrados nem hashes: só
 * (unidade, id_cliente, origem_versao, key_id), como no contrato.
 */
import { Pool } from 'pg';
import { opcoesConexao } from './crm-etl.destino';
import { ContagensPii, ExclusoesPii, ModoPii, RawClientePii } from './crm-etl.pii';

export interface ExecucaoPii {
  id: string;
  unidade: string;
  modo: ModoPii;
  iniciadoEm: Date;
  versaoJob: string | null;
}

export interface EstadoPii {
  versao: number | null;
  keyId: string;
}

export interface DestinoPii {
  /** As tabelas da M1 existem? Sem elas a PII não roda (o deploy não depende da ordem). */
  pronto(): Promise<boolean>;
  /** O universo: os clientes da unidade em raw.clientes. */
  universo(unidade: string): Promise<string[]>;
  /** O que já está gravado (só versão e chave). */
  estado(unidade: string): Promise<Map<string, EstadoPii>>;
  exclusoes(unidade: string): Promise<ExclusoesPii>;
  /** Fim da última passada completa/semanal ok. */
  ultimaCompletaOk(unidade: string): Promise<Date | null>;
  /** Upsert de um lote (uma transação; idempotente). */
  gravarLinhas(unidade: string, linhas: RawClientePii[]): Promise<void>;
  /** Fecha a passada: a linha ok do raw.pii_runs. */
  registrarOk(exec: ExecucaoPii, contagens: ContagensPii): Promise<void>;
  registrarErro(exec: ExecucaoPii, erro: string): Promise<void>;
  fechar(): Promise<void>;
}

const COLUNAS: [keyof RawClientePii, string][] = [
  ['unidade', 'text'],
  ['id_cliente', 'bigint'],
  ['id_pessoa', 'bigint'],
  ['origem_versao', 'bigint'],
  ['key_id', 'text'],
  ['nome_enc', 'text'],
  ['doc_enc', 'text'],
  ['tel_enc', 'text'],
  ['email_enc', 'text'],
  ['tel_hash', 'text'],
  ['tel_hashes_outros', 'text[]'],
  ['email_hash', 'text'],
  ['hash_key_id', 'text'],
];

const LOTE_SQL = 1000;

/**
 * SUBSTITUIÇÃO por lote (delete + insert na mesma transação), não upsert:
 * ON CONFLICT … EXCLUDED exige SELECT nas colunas, e o crm_etl_lhg não lê os
 * cifrados nem os hashes (de propósito; só unidade, id_cliente, origem_versao
 * e key_id). O DELETE só filtra por colunas que ele lê. O MESMO SQL da PII da
 * noite e da carga sob demanda.
 */
export function sqlsPii(schema: string): { apaga: string; insere: string } {
  const tab = `"${schema}"."clientes_pii"`;
  const cols = COLUNAS.map(([n]) => n);
  const tipos = COLUNAS.map(([n, t]) => `${n} ${t}`).join(', ');
  return {
    apaga: `DELETE FROM ${tab} WHERE unidade = $1 AND id_cliente = ANY($2::bigint[])`,
    insere: `INSERT INTO ${tab} (${cols.join(', ')}) SELECT ${cols.join(', ')} FROM jsonb_to_recordset($1::jsonb) AS x(${tipos})`,
  };
}

export class DestinoPiiPg implements DestinoPii {
  private pool: Pool;

  constructor(
    url: string,
    private readonly schema: string,
    ca: string | null = null,
  ) {
    this.pool = new Pool({ ...opcoesConexao(url, ca), max: 1, idleTimeoutMillis: 30000, connectionTimeoutMillis: 15000 });
    this.pool.on('error', () => undefined);
  }

  private t(nome: string) {
    return `"${this.schema}"."${nome}"`;
  }

  async pronto(): Promise<boolean> {
    const r = await this.pool.query(
      'SELECT to_regclass($1) IS NOT NULL AND to_regclass($2) IS NOT NULL AS ok',
      [`${this.schema}.clientes_pii`, `${this.schema}.pii_runs`],
    );
    return !!r.rows[0]?.ok;
  }

  async universo(unidade: string): Promise<string[]> {
    const r = await this.pool.query(`SELECT id_cliente::text AS id FROM ${this.t('clientes')} WHERE unidade = $1`, [unidade]);
    return r.rows.map((x) => x.id as string);
  }

  async estado(unidade: string): Promise<Map<string, EstadoPii>> {
    const r = await this.pool.query(
      `SELECT id_cliente::text AS id, origem_versao::text AS versao, key_id FROM ${this.t('clientes_pii')} WHERE unidade = $1`,
      [unidade],
    );
    return new Map(r.rows.map((x) => [x.id, { versao: x.versao == null ? null : Number(x.versao), keyId: x.key_id }]));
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

  async ultimaCompletaOk(unidade: string): Promise<Date | null> {
    const r = await this.pool.query(
      `SELECT max(terminado_em) AS em FROM ${this.t('pii_runs')}
       WHERE unidade = $1 AND status = 'ok' AND modo IN ('completa', 'semanal')`,
      [unidade],
    );
    return r.rows[0]?.em ?? null;
  }

  async gravarLinhas(unidade: string, linhas: RawClientePii[]): Promise<void> {
    if (!linhas.length) return;
    const { apaga, insere } = sqlsPii(this.schema);
    const cli = await this.pool.connect();
    try {
      await cli.query('BEGIN');
      const trava = await cli.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok', [`crm_pii:${unidade}`]);
      if (!trava.rows[0]?.ok) throw new Error('crm_pii: outra gravação da unidade em andamento');
      for (let i = 0; i < linhas.length; i += LOTE_SQL) {
        const bloco = linhas.slice(i, i + LOTE_SQL);
        if (bloco.some((l) => l.unidade !== unidade)) throw new Error('crm_pii: linha de outra unidade no lote');
        await cli.query(apaga, [unidade, bloco.map((l) => l.id_cliente)]);
        await cli.query(insere, [JSON.stringify(bloco)]);
      }
      await cli.query('COMMIT');
    } catch (e) {
      await cli.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      cli.release();
    }
  }

  async registrarOk(exec: ExecucaoPii, contagens: ContagensPii): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.t('pii_runs')} (id, unidade, modo, iniciado_em, terminado_em, status, contagens, versao_job)
       VALUES ($1, $2, $3, $4, now(), 'ok', $5::jsonb, $6)`,
      [exec.id, exec.unidade, exec.modo, exec.iniciadoEm, JSON.stringify(contagens), exec.versaoJob],
    );
  }

  async registrarErro(exec: ExecucaoPii, erro: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.t('pii_runs')} (id, unidade, modo, iniciado_em, terminado_em, status, versao_job, erro)
       VALUES ($1, $2, $3, $4, now(), 'erro', $5, $6)`,
      [exec.id, exec.unidade, exec.modo, exec.iniciadoEm, exec.versaoJob, erro.slice(0, 200)],
    );
  }

  async fechar(): Promise<void> {
    await this.pool.end();
  }
}

// ── Memória (destino falso) ────────────────────────────────────────────────
export interface RunPiiMemoria extends ExecucaoPii {
  status: 'ok' | 'erro';
  terminadoEm: Date;
  contagens?: ContagensPii;
  erro?: string;
}

export class DestinoPiiMemoria implements DestinoPii {
  readonly linhas = new Map<string, RawClientePii>();
  readonly runs: RunPiiMemoria[] = [];
  readonly exclusoesLgpd: { unidade: string | null; id_cliente: string | null; doc_hash: string | null }[] = [];
  /** raw.clientes (o universo), por unidade. */
  readonly clientesRaw = new Map<string, string[]>();
  existe = true;
  /** Relógio dos runs (testes). */
  relogio: () => number = Date.now;

  async pronto() {
    return this.existe;
  }
  async universo(unidade: string) {
    return [...(this.clientesRaw.get(unidade) ?? [])];
  }
  async estado(unidade: string) {
    const m = new Map<string, EstadoPii>();
    for (const l of this.linhas.values())
      if (l.unidade === unidade) m.set(l.id_cliente, { versao: l.origem_versao, keyId: l.key_id });
    return m;
  }
  async exclusoes(unidade: string) {
    const ex: ExclusoesPii = { clientes: new Set(), docHashes: new Set() };
    for (const x of this.exclusoesLgpd) {
      if (x.unidade !== unidade && !(x.unidade === null && x.doc_hash)) continue;
      if (x.doc_hash) ex.docHashes.add(x.doc_hash);
      else if (x.id_cliente) ex.clientes.add(x.id_cliente);
    }
    return ex;
  }
  async ultimaCompletaOk(unidade: string) {
    const ok = this.runs
      .filter((r) => r.unidade === unidade && r.status === 'ok' && r.modo !== 'incremental')
      .map((r) => r.terminadoEm.getTime());
    return ok.length ? new Date(Math.max(...ok)) : null;
  }
  /** Para testar falha no meio: falha ao gravar o N-ésimo lote (1 = o primeiro). */
  falharNoLote: number | null = null;
  private lotes = 0;
  async gravarLinhas(_unidade: string, linhas: RawClientePii[]) {
    if (!linhas.length) return;
    if (this.falharNoLote === ++this.lotes) throw new Error("falha simulada");
    for (const l of linhas) this.linhas.set(`${l.unidade}|${l.id_cliente}`, { ...l });
  }
  async registrarOk(exec: ExecucaoPii, contagens: ContagensPii) {
    this.runs.push({ ...exec, status: 'ok', terminadoEm: new Date(this.relogio()), contagens });
  }
  async registrarErro(exec: ExecucaoPii, erro: string) {
    this.runs.push({ ...exec, status: 'erro', terminadoEm: new Date(this.relogio()), erro });
  }
  async fechar() {}
}

/**
 * DDL de TESTE (aproxima a M1 do CRM, que é a fonte de verdade): só para o
 * teste do gravador Pg num schema descartável.
 */
export function ddlPiiTeste(schema: string): string {
  return `
CREATE TABLE ${schema}.clientes_pii (
  unidade text NOT NULL, id_cliente bigint NOT NULL, id_pessoa bigint, origem_versao bigint,
  key_id text NOT NULL,
  nome_enc text CHECK (nome_enc IS NULL OR length(decode(nome_enc, 'base64')) >= 29),
  doc_enc text CHECK (doc_enc IS NULL OR length(decode(doc_enc, 'base64')) >= 29),
  tel_enc text CHECK (tel_enc IS NULL OR length(decode(tel_enc, 'base64')) >= 29),
  email_enc text CHECK (email_enc IS NULL OR length(decode(email_enc, 'base64')) >= 29),
  tel_hash text CHECK (tel_hash ~ '^[0-9a-f]{64}$'),
  tel_hashes_outros text[],
  email_hash text CHECK (email_hash ~ '^[0-9a-f]{64}$'),
  hash_key_id text,
  atualizado_em timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (unidade, id_cliente)
);
CREATE TABLE ${schema}.pii_runs (
  id uuid PRIMARY KEY, unidade text NOT NULL,
  modo text NOT NULL CHECK (modo IN ('completa', 'incremental', 'semanal')),
  iniciado_em timestamptz NOT NULL, terminado_em timestamptz,
  status text NOT NULL CHECK (status IN ('ok', 'erro')),
  contagens jsonb, versao_job text, erro text
);
CREATE TABLE ${schema}.lgpd_exclusoes (
  id bigserial PRIMARY KEY, doc_hash text, unidade text, id_cliente bigint,
  solicitado_em timestamptz NOT NULL DEFAULT now(), aplicado_em timestamptz,
  base_legal text NOT NULL DEFAULT 'LGPD'
);`;
}
