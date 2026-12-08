// Carga SOB DEMANDA de cliente novo (CRM_SOB_DEMANDA): configuração desligada
// por padrão, fila do coletor, lote = as MESMAS linhas do ETL/PII da noite,
// LGPD, pausa na janela da madrugada, falha devolve à fila, transação única
// no Pg e nenhum dado pessoal em log. Tudo FICTÍCIO (nomes, documentos e
// contatos inventados; chaves de TESTE). Rodar depois do build (lhg-api/dist).
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(new URL("../lhg-api/package.json", import.meta.url));
require("reflect-metadata");
const { Logger } = require("@nestjs/common");
const cfgm = require("../lhg-api/dist/crm-etl/crm-etl.config.js");
const pii = require("../lhg-api/dist/crm-etl/crm-etl.pii.js");
const pd = require("../lhg-api/dist/crm-etl/crm-etl.pii-destino.js");
const raw = require("../lhg-api/dist/crm-etl/crm-etl.raw.js");
const tr = require("../lhg-api/dist/crm-etl/crm-etl.transformar.js");
const sd = require("../lhg-api/dist/crm-etl/crm-etl.sob-demanda.js");
const { SuiteStatusService } = require("../lhg-api/dist/suite-status/suite-status.service.js");
const { DestinoSuitesMemoria } = require("../lhg-api/dist/suite-status/suite-status.destino.js");
const { SQL_TEM_ORDEM } = require("../lhg-api/dist/suite-status/suite-status.sql.js");

const HMAC_TESTE = "chave-de-teste-FICTICIA-nao-usar-em-producao-01";
const AES_TESTE = crypto.randomBytes(32);
const env = (extra = {}) => ({
  CRM_ETL_DATABASE_URL: "postgres://falso",
  CRM_DOC_HMAC_KEYS: `k1:${HMAC_TESTE}`,
  CRM_PII_KEYS: `p1:${AES_TESTE.toString("base64")}`,
  CRM_PII_UNIDADES: "altana,tout",
  ...extra,
});
const CHAVES = { aes: { id: "p1", chave: AES_TESTE }, hmac: { id: "k1", segredo: HMAC_TESTE } };
const NOME = "Pessoa Ficticia Gama";
const DOC = "111.444.777-35";
const linhaAutomo = (o = {}) => ({
  id_cliente: "101",
  id_pessoa: "9001",
  versao: "3",
  nome: NOME,
  primeiro_nome: "Pessoa",
  doc: DOC,
  celular: "(11) 98765-4321",
  telefone1: null,
  telefone2: null,
  email: "gama.ficticia@example.com",
  sexo: "FEMININO",
  ano_nascimento: 1990,
  cadastro_em: "2026-12-08T13:00:00Z",
  ...o,
});
const semExclusoes = () => ({ clientes: new Set(), docHashes: new Set() });
// 08/12/2026 14:00 em SP (fora da janela 02-06).
const TARDE = Date.parse("2026-12-08T17:00:00Z");
const MADRUGADA = Date.parse("2026-12-08T06:30:00Z"); // 03:30 em SP

describe("configuração", () => {
  test("desligada por padrão; exige ETL e PII; roda só nas unidades da PII", () => {
    const etl = cfgm.lerConfigCrmEtl(env());
    assert.equal(sd.lerConfigSobDemanda(env(), etl).ativo, false);
    const c = sd.lerConfigSobDemanda(env({ CRM_SOB_DEMANDA: "true" }), etl);
    assert.deepEqual([c.ativo, c.unidades], [true, ["altana", "tout"]]);
    const semPii = cfgm.lerConfigCrmEtl(env({ CRM_PII_KEYS: "" }));
    assert.match(sd.lerConfigSobDemanda(env({ CRM_SOB_DEMANDA: "true" }), semPii).motivo, /^PII desligada/);
    // Restringe a carga (ex.: só a Tout) sem mexer na PII da noite; fora da PII não liga.
    const soTout = sd.lerConfigSobDemanda(env({ CRM_SOB_DEMANDA: "true", CRM_SOB_DEMANDA_UNIDADES: " tout ,tout" }), etl);
    assert.deepEqual([soTout.ativo, soTout.unidades, etl.pii.unidades], [true, ["tout"], ["altana", "tout"]]);
    const fora = sd.lerConfigSobDemanda(env({ CRM_SOB_DEMANDA: "true", CRM_SOB_DEMANDA_UNIDADES: "liv" }), etl);
    assert.deepEqual([fora.ativo, fora.motivo], [false, "CRM_SOB_DEMANDA_UNIDADES fora de CRM_PII_UNIDADES"]);
    const semEtl = cfgm.lerConfigCrmEtl(env({ CRM_ETL_DATABASE_URL: "" }));
    assert.match(sd.lerConfigSobDemanda(env({ CRM_SOB_DEMANDA: "true" }), semEtl).motivo, /^ETL desligado/);
  });
});

describe("fila", () => {
  test("só enfileira ligada; sem duplicar; ignora nulos e conhecidos; tira em lotes; devolve", () => {
    const f = new sd.FilaClientesNovos();
    f.enfileirar("tout", [1, 2]);
    assert.equal(f.tamanho("tout"), 0);
    f.ativa = true;
    f.enfileirar("tout", [1, 2, 2, null, undefined, -5, 1.5, 3]);
    assert.equal(f.tamanho("tout"), 3);
    f.conhecer("tout", [4]);
    f.enfileirar("tout", [4]);
    assert.equal(f.tamanho("tout"), 3);
    assert.deepEqual(f.tirar("tout", 2), [1, 2]);
    assert.deepEqual(f.tirar("tout", 50), [3]);
    f.devolver("tout", [1]);
    assert.deepEqual(f.tirar("tout", 50), [1]);
    f.ativa = false;
    f.devolver("tout", [7]); // devolver vale mesmo com a fila parada
    assert.equal(f.tamanho("tout"), 1);
  });
});

describe("lote", () => {
  test("raw.clientes = a MESMA linha do ETL (sem nome nem documento); PII cifrada; LGPD e sem pessoa", () => {
    const linhas = [
      linhaAutomo(),
      linhaAutomo({ id_cliente: "102", id_pessoa: null, nome: null, doc: null }),
      linhaAutomo({ id_cliente: "103", doc: "529.982.247-25" }),
    ];
    const ex = { clientes: new Set(["103"]), docHashes: new Set() };
    const lote = sd.montarLoteSobDemanda("tout", 5, 1, linhas, CHAVES, ex);
    assert.deepEqual(lote.contagens, { pedidos: 5, ja_existiam: 1, nao_encontrados: 1, clientes: 3, pii: 1, sem_pessoa: 1, excluidos_lgpd: 1 });
    // A mesma função do ETL da noite.
    const un = tr.unidadeCrm("tout");
    assert.deepEqual(lote.clientes[0], tr.clienteRaw(un, CHAVES.hmac, linhaAutomo()));
    assert.equal(lote.clientes[0].doc_key_id, "k1");
    assert.match(lote.clientes[0].doc_hash, /^[0-9a-f]{64}$/);
    assert.deepEqual([lote.clientes[0].genero, lote.clientes[0].genero_fonte], ["F", "automo"]);
    const txt = JSON.stringify(lote.clientes);
    assert.ok(!txt.includes("Ficticia") && !txt.includes("111.444") && !txt.includes("example.com"));
    // PII: a mesma linhaPii da noite; o excluído (103) não vai.
    assert.deepEqual(lote.pii.map((p) => p.id_cliente), ["101"]);
    // Cifrado com IV aleatório: compara o que é determinístico (hashes, chaves, versão).
    const sem = ({ nome_enc, doc_enc, tel_enc, email_enc, ...r }) => r;
    assert.deepEqual(sem(lote.pii[0]), sem(pii.linhaPii("tout", "BR", { ...linhaAutomo(), versao: 3 }, CHAVES)));
    assert.ok(lote.pii[0].doc_enc && lote.pii[0].tel_enc && lote.pii[0].email_enc);
    assert.equal(pii.decifrar(AES_TESTE, pii.aadPii("tout", "101", "nome"), lote.pii[0].nome_enc), NOME);
  });
});

describe("job", () => {
  function montar({ existentes = [], linhas = [linhaAutomo()] } = {}) {
    const s = Object.create(sd.CrmSobDemandaService.prototype);
    Object.assign(s, {
      logger: new Logger("CrmSobDemanda"),
      etl: cfgm.lerConfigCrmEtl(env()),
      config: { ativo: true, motivo: null, unidades: ["altana", "tout"] },
      fila: new sd.FilaClientesNovos(),
      rodando: false,
      semTabelaAvisado: null,
      falhando: new Set(),
      relogio: () => TARDE,
    });
    s.fila.ativa = true;
    const d = new sd.DestinoSobDemandaMemoria();
    for (const id of existentes) d.clientes.set(`tout:${id}`, { id_cliente: String(id) });
    s.destino = d;
    s.lidos = [];
    s.leitor = async (slug, ids) => {
      s.lidos.push([slug, ids]);
      return linhas.filter((l) => ids.includes(Number(l.id_cliente)));
    };
    return { s, d };
  }

  test("carrega só o novo, numa gravação com o run; na rodada seguinte não pergunta de novo", async () => {
    const { s, d } = montar({ existentes: [55] });
    s.fila.enfileirar("tout", [101, 55]);
    await s.rodada();
    assert.deepEqual(s.lidos, [["tout", [101]]]);
    assert.ok(d.clientes.has("tout:101") && d.pii.has("tout:101"));
    assert.deepEqual(d.runs.map((r) => [r.unidade, r.status, r.contagens.clientes, r.contagens.ja_existiam]), [["tout", "ok", 1, 1]]);
    s.fila.enfileirar("tout", [101, 55]);
    assert.equal(s.fila.tamanho("tout"), 0);
    await s.rodada();
    assert.equal(d.runs.length, 1);
  });

  test("tudo já existe: nenhuma leitura na réplica, nenhuma gravação, nenhum run", async () => {
    const { s, d } = montar({ existentes: [101] });
    s.fila.enfileirar("tout", [101]);
    await s.rodada();
    assert.deepEqual([s.lidos.length, d.runs.length], [0, 0]);
  });

  test("na janela da madrugada não roda (a fila espera o fim da janela)", async () => {
    const { s, d } = montar();
    s.relogio = () => MADRUGADA;
    s.fila.enfileirar("tout", [101]);
    await s.rodada();
    assert.deepEqual([s.lidos.length, d.runs.length, s.fila.tamanho("tout")], [0, 0, 1]);
  });

  test("unidade fora da PII não roda; sem a tabela do CRM não roda", async () => {
    const { s, d } = montar();
    s.fila.enfileirar("liv", [101]);
    await s.rodada();
    assert.equal(s.lidos.length, 0);
    d.tabelas = false;
    s.fila.enfileirar("tout", [101]);
    await s.rodada();
    assert.deepEqual([s.lidos.length, s.fila.tamanho("tout")], [0, 1]);
  });

  test("falha: devolve à fila, registra o erro UMA vez (só a classe) e grava na volta", async () => {
    const { s, d } = montar();
    d.falhar = true;
    s.fila.enfileirar("tout", [101]);
    await s.rodada();
    await s.rodada();
    assert.deepEqual(d.runs.map((r) => [r.status, r.erro]), [["erro", "Error:08006"]]);
    assert.equal(s.fila.tamanho("tout"), 1);
    d.falhar = false;
    await s.rodada();
    assert.deepEqual(d.runs.map((r) => r.status), ["erro", "ok"]);
    assert.ok(d.pii.has("tout:101"));
  });

  test("lote de no máximo 50 por unidade e rodada", async () => {
    const ids = Array.from({ length: 70 }, (_, i) => 1000 + i);
    const { s } = montar({ linhas: ids.map((id) => linhaAutomo({ id_cliente: String(id) })) });
    s.fila.enfileirar("tout", ids);
    await s.rodada();
    assert.deepEqual([s.lidos[0][1].length, s.fila.tamanho("tout")], [50, 20]);
  });

  test("nenhum dado pessoal nos logs", async () => {
    const saida = [];
    const orig = { log: Logger.prototype.log, warn: Logger.prototype.warn, error: Logger.prototype.error };
    for (const k of Object.keys(orig)) Logger.prototype[k] = function (m) { saida.push(String(m)); };
    try {
      const { s, d } = montar();
      s.fila.enfileirar("tout", [101]);
      await s.rodada();
      d.falhar = true;
      s.fila.enfileirar("tout", [102]);
      await s.rodada();
    } finally {
      Object.assign(Logger.prototype, orig);
    }
    assert.ok(saida.some((l) => l.startsWith("crm_sob_demanda.ok unidade=tout")));
    const tudo = saida.join("\n");
    for (const proibido of ["Ficticia", "111.444", "98765", "example.com", "9001"]) assert.ok(!tudo.includes(proibido), proibido);
  });
});

describe("coletor → fila", () => {
  test("titular, acompanhantes e clientes das reservas entram na fila (só com o job ligado)", async () => {
    const s = new SuiteStatusService();
    s.config = { ...s.config, ativo: true, unidades: ["tout"], reservas: true };
    s.destino = new DestinoSuitesMemoria();
    s.fila = new sd.FilaClientesNovos();
    let t = Date.parse("2026-12-02T17:00:00.000Z");
    s.agora = () => new Date((t += 30_000));
    const leitura = {
      em_recuperacao: true, wal_em_dia: true, replay_em: "2026-12-02T16:59:59Z", atraso_s: 1,
      abertos: [{ id_apartamento: 1, suite: "101", categoria_id: 6, categoria: "A", id_historico: 10, id_apartamentostate: 700, estado: "LOCADO", inicio: "2026-12-02T10:00:00.000", fim: null, id_estadia: 700 }],
      eventos: [],
      em_curso: [{ id_locacao: 700, id_estadia: 700, id_apartamento: 1, id_cliente: 42, inicio: "2026-12-02T13:00:00.000", ids_acompanhantes: [77, 78] }],
      fechadas: [],
      reservas: [{ id_reserva: 5, versao: 0, id_apartamento_reservado: 1, categoria_id: 6, inicio_previsto: "2026-12-02T20:00:00.000", fim_previsto: null, periodo: null, origem: "RESERVA_API", id_cliente: 99, id_reserva_externa: null, cancelada_em: null, no_show: false, id_locacao: null, criada_em: null }],
    };
    s.leitor = async (_slug, sql) => (sql === SQL_TEM_ORDEM ? { tem_ordem: true } : leitura);
    await s.rodada();
    assert.equal(s.fila.tamanho("tout"), 0); // job desligado: nada guardado
    s.fila.ativa = true;
    leitura.em_curso[0].ids_acompanhantes = [77, 78, 79];
    await s.rodada();
    assert.deepEqual(s.fila.tirar("tout", 50).sort((a, b) => a - b), [42, 77, 78, 79]);
    // Restart do coletor: quem já estava em curso/reservado também entra.
    const s2 = new SuiteStatusService();
    s2.config = s.config;
    s2.destino = s.destino;
    s2.fila = s.fila;
    s2.agora = s.agora;
    s2.leitor = s.leitor;
    await s2.rodada();
    assert.deepEqual(s2.fila.tirar("tout", 50).sort((a, b) => a - b), [42, 77, 78, 79, 99]);
  });
});

// ── Gravador Pg (só com TEST_DATABASE_URL) ──────────────────────────────────
describe("destino Pg", { skip: !process.env.TEST_DATABASE_URL && "sem TEST_DATABASE_URL" }, () => {
  const schema = `crm_sd_teste_${crypto.randomBytes(4).toString("hex")}`;
  const papel = `crm_sd_job_${crypto.randomBytes(4).toString("hex")}`;
  const senhaTeste = crypto.randomBytes(16).toString("hex"); // só deste banco descartável
  let pg;
  let d;
  after(async () => {
    if (!pg) return;
    await d?.fechar();
    const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await c.connect();
    await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await c.query(`DROP OWNED BY ${papel}`).catch(() => undefined);
    await c.query(`DROP ROLE IF EXISTS ${papel}`);
    await c.end();
  });

  test("com os grants do crm_etl_lhg: existentes, transação única (clientes + PII + run), erro só com a classe", async () => {
    pg = require("pg");
    const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await c.connect();
    await c.query(raw.ddlRaw(schema));
    await c.query(pd.ddlPiiTeste(schema));
    await c.query(`CREATE TABLE ${schema}.sob_demanda_runs (
      id bigserial PRIMARY KEY, unidade text NOT NULL, iniciado_em timestamptz NOT NULL, terminado_em timestamptz,
      status text NOT NULL CHECK (status IN ('ok','erro')), contagens jsonb, erro text CHECK (char_length(erro) <= 80))`);
    await c.query(`CREATE ROLE ${papel} LOGIN PASSWORD '${senhaTeste}'`);
    await c.query(`GRANT USAGE ON SCHEMA ${schema} TO ${papel}`);
    await c.query(`GRANT SELECT, INSERT, UPDATE ON ${schema}.clientes TO ${papel}`);
    await c.query(`GRANT SELECT (unidade, id_cliente, origem_versao, key_id), INSERT, UPDATE, DELETE ON ${schema}.clientes_pii TO ${papel}`);
    await c.query(`GRANT SELECT ON ${schema}.lgpd_exclusoes TO ${papel}`);
    await c.query(`GRANT SELECT, INSERT, UPDATE ON ${schema}.sob_demanda_runs TO ${papel}`);
    await c.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${schema} TO ${papel}`);
    const u = new URL(process.env.TEST_DATABASE_URL);
    u.username = papel;
    u.password = senhaTeste;
    d = new sd.DestinoSobDemandaPg(u.toString(), schema);
    assert.equal(await d.pronto(), true);
    await c.query(`INSERT INTO ${schema}.clientes (unidade, id_cliente, tem_telefone, tem_email) VALUES ('tout', 55, false, false), ('altana', 101, false, false)`);
    assert.deepEqual([...(await d.existentes("tout", [55, 101]))], [55]);
    await c.query(`INSERT INTO ${schema}.lgpd_exclusoes (unidade, id_cliente) VALUES ('tout', 103)`);
    const ex = await d.exclusoes("tout");
    assert.deepEqual([...ex.clientes], ["103"]);

    const lote = sd.montarLoteSobDemanda("tout", 2, 0, [linhaAutomo(), linhaAutomo({ id_cliente: "103", doc: "529.982.247-25" })], CHAVES, ex);
    await d.gravar("tout", lote, new Date());
    await d.gravar("tout", lote, new Date()); // idempotente
    const cl = (await c.query(`SELECT id_cliente::int, doc_key_id, genero FROM ${schema}.clientes WHERE unidade = 'tout' ORDER BY 1`)).rows;
    assert.deepEqual(cl.map((r) => [r.id_cliente, r.doc_key_id, r.genero]), [[55, null, null], [101, "k1", "F"], [103, "k1", "F"]]);
    const pl = (await c.query(`SELECT id_cliente::int, nome_enc FROM ${schema}.clientes_pii WHERE unidade = 'tout'`)).rows;
    assert.deepEqual(pl.map((r) => r.id_cliente), [101]);
    assert.equal(pii.decifrar(AES_TESTE, pii.aadPii("tout", "101", "nome"), pl[0].nome_enc), NOME);

    // Falha no meio (PII recusada pela barreira da M1): nada do lote fica, nem o run.
    const ruim = { ...lote, clientes: [{ ...lote.clientes[0], id_cliente: "201" }], pii: [{ ...lote.pii[0], id_cliente: "201", nome_enc: "texto em claro" }] };
    await assert.rejects(d.gravar("tout", ruim, new Date()));
    assert.equal((await c.query(`SELECT count(*)::int n FROM ${schema}.clientes WHERE id_cliente = 201`)).rows[0].n, 0);
    // Com o ETL da unidade gravando (mesma trava), não grava.
    const etl = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await etl.connect();
    await etl.query("BEGIN");
    await etl.query("SELECT pg_advisory_xact_lock(hashtext('crm_etl:tout'))");
    await assert.rejects(d.gravar("tout", lote, new Date()), /em andamento/);
    await etl.query("ROLLBACK");
    await etl.end();

    await d.registrarErro("tout", new Date(), "Error:42501", { pedidos: 3 });
    const runs = (await c.query(`SELECT status, erro, contagens FROM ${schema}.sob_demanda_runs ORDER BY id`)).rows;
    assert.deepEqual(runs.map((r) => [r.status, r.erro]), [["ok", null], ["ok", null], ["erro", "Error:42501"]]);
    assert.equal(runs[0].contagens.pii, 1);
    await c.end();
  });
});
