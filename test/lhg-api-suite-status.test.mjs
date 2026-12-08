// Coletor do mosaico de suítes (lhg-api → ops do Supabase do CRM): config
// desligada por padrão, consulta com ids validados, regras de mudança (status,
// eventos do histórico, estadias em curso), fuso por unidade e isolamento de
// falhas. Réplica e destino FALSOS. Rodar depois do build: node --test test/
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(new URL("../lhg-api/package.json", import.meta.url));
require("reflect-metadata");
const { lerConfigSuiteStatus } = require("../lhg-api/dist/suite-status/suite-status.config.js");
const { sqlLeitura, SQL_TEM_ORDEM } = require("../lhg-api/dist/suite-status/suite-status.sql.js");
const regras = require("../lhg-api/dist/suite-status/suite-status.regras.js");
const { DestinoSuitesMemoria, sqlUpsert } = require("../lhg-api/dist/suite-status/suite-status.destino.js");
const { SuiteStatusService } = require("../lhg-api/dist/suite-status/suite-status.service.js");

const SP = "America/Sao_Paulo";
const AGORA = "2026-12-02T17:00:00.000Z";

const linha = (o) => ({
  id_apartamento: 1,
  suite: "101",
  categoria_id: 6,
  categoria: "A",
  id_historico: 10,
  id_apartamentostate: 500,
  estado: "LIVRE",
  inicio: "2026-12-02T10:00:00.000",
  fim: null,
  id_estadia: null,
  ...o,
});
const leitura = (o = {}) => ({
  em_recuperacao: true,
  wal_em_dia: true,
  replay_em: "2026-12-02T16:59:59Z",
  atraso_s: 1,
  abertos: [],
  eventos: [],
  em_curso: [],
  fechadas: [],
  ...o,
});

describe("config", () => {
  test("desligado por padrão, mesmo com a URL do CRM", () => {
    const c = lerConfigSuiteStatus({ CRM_ETL_DATABASE_URL: "postgres://x/y" });
    assert.equal(c.ativo, false);
    assert.match(c.motivo, /SUITE_STATUS_LIGADO/);
  });
  test("liga só com true + URL; schema ops; URL própria tem preferência", () => {
    assert.equal(lerConfigSuiteStatus({ SUITE_STATUS_LIGADO: "1", CRM_ETL_DATABASE_URL: "postgres://x/y" }).ativo, false);
    assert.equal(lerConfigSuiteStatus({ SUITE_STATUS_LIGADO: "true" }).ativo, false);
    const c = lerConfigSuiteStatus({ SUITE_STATUS_LIGADO: "true", CRM_ETL_DATABASE_URL: "postgres://etl/y" });
    assert.equal(c.ativo, true);
    assert.equal(c.schema, "ops");
    assert.equal(c.urlDestino, "postgres://etl/y");
    assert.deepEqual(c.unidades, ["lush_ipiranga", "lush_lapa", "tout", "andar_de_cima", "liv", "altana"]);
    const p = lerConfigSuiteStatus({
      SUITE_STATUS_LIGADO: "true",
      CRM_ETL_DATABASE_URL: "postgres://etl/y",
      SUITE_STATUS_DATABASE_URL: "postgres://coletor/y",
    });
    assert.equal(p.urlDestino, "postgres://coletor/y");
  });
  test("SUITE_STATUS_UNIDADES restringe as unidades; fora das 6 LHG não liga", () => {
    const base = { SUITE_STATUS_LIGADO: "true", SUITE_STATUS_DATABASE_URL: "postgres://coletor/y" };
    const uma = lerConfigSuiteStatus({ ...base, SUITE_STATUS_UNIDADES: " lush_lapa " });
    assert.equal(uma.ativo, true);
    assert.deepEqual(uma.unidades, ["lush_lapa"]);
    assert.deepEqual(lerConfigSuiteStatus({ ...base, SUITE_STATUS_UNIDADES: "lush_lapa,tout,lush_lapa" }).unidades, ["lush_lapa", "tout"]);
    assert.equal(lerConfigSuiteStatus({ ...base, SUITE_STATUS_UNIDADES: "" }).unidades.length, 6);
    const ruim = lerConfigSuiteStatus({ ...base, SUITE_STATUS_UNIDADES: "lush_lapa,getan_grid" });
    assert.equal(ruim.ativo, false);
    assert.match(ruim.motivo, /fora das 6 LHG/);
  });
  test("schema inválido ou certificado ilegível não liga (falha fechada)", () => {
    const base = { SUITE_STATUS_LIGADO: "true", CRM_ETL_DATABASE_URL: "postgres://x/y" };
    assert.equal(lerConfigSuiteStatus({ ...base, SUITE_STATUS_SCHEMA: 'ops"; drop' }).ativo, false);
    assert.equal(lerConfigSuiteStatus({ ...base, CRM_ETL_DB_CA: "lixo" }).ativo, false);
  });
});

describe("consulta", () => {
  const p = { categorias: [6, 7], marca: null, pendentes: [], pendentesLocacao: [], temOrdem: false };
  test("1ª vez: sem eventos do histórico (FALSE) nem fechadas; categorias no filtro", () => {
    const s = sqlLeitura(p);
    assert.match(s, /AND \(FALSE\)/);
    assert.match(s, /ca\.id IN \(6,7\)/);
    assert.match(s, /'\[\]'::json AS fechadas/);
    assert.doesNotMatch(s, /x\.ordem/);
  });
  test("com marca, pendentes e locações em curso; ordem só onde existe", () => {
    const s = sqlLeitura({ ...p, marca: 99, pendentes: [5, 6], pendentesLocacao: [700], temOrdem: true });
    assert.match(s, /h\.id > 99 OR h\.id IN \(5,6\)/);
    assert.match(s, /id_apartamentostate IN \(700\)/);
    assert.match(s, /x\.ordem NULLS LAST/);
  });
  test("recusa valor que não seja inteiro (nada de texto no SQL)", () => {
    assert.throws(() => sqlLeitura({ ...p, marca: "1; drop table x" }), /não inteiro/);
    assert.throws(() => sqlLeitura({ ...p, marca: 1, pendentes: [1.5] }), /não inteiro/);
    assert.throws(() => sqlLeitura({ ...p, categorias: [] }), /sem categorias/);
  });
  test("SQL de capacidade e upsert com chave do contrato", () => {
    assert.match(SQL_TEM_ORDEM, /col_locacaoapartamento_cliente/);
    const u = sqlUpsert('"ops"."suite_evento"', { unidade: "text", id_historico: "bigint", inicio: "timestamptz", fim: "timestamptz" }, ["unidade", "id_historico", "inicio"]);
    assert.match(u, /ON CONFLICT \(unidade, id_historico, inicio\) DO UPDATE SET fim = EXCLUDED\.fim/);
  });
});

describe("regras", () => {
  test("1ª leitura: grava todas as suítes e os eventos começam pelos abertos", () => {
    const l = leitura({ abertos: [linha({}), linha({ id_apartamento: 2, suite: "102", id_historico: 12 })] });
    const p = regras.planejar("tout", SP, regras.estadoVazio(), l, AGORA);
    assert.equal(p.status.length, 2);
    assert.equal(p.eventos.length, 2);
    assert.equal(p.novoEstado.marca, 12);
    assert.deepEqual(p.novoEstado.pendentes, [10, 12]);
    assert.equal(p.status[0].estado_desde, "2026-12-02T10:00:00.000-03:00");
    assert.equal(p.status[0].visto_em, AGORA);
  });

  test("sem mudança: nada a gravar (nem visto_em)", () => {
    const l = leitura({ abertos: [linha({})] });
    const p1 = regras.planejar("tout", SP, regras.estadoVazio(), l, AGORA);
    const p2 = regras.planejar("tout", SP, p1.novoEstado, l, "2026-12-02T17:00:30.000Z");
    assert.equal(p2.status.length, 0);
    assert.equal(p2.eventos.length, 0);
    assert.equal(p2.remover.length, 0);
    assert.equal(p2.novoEstado.status.get(1).visto_em, AGORA);
  });

  test("transição: o evento novo entra, o anterior fecha, só a suíte que mudou é regravada", () => {
    const l1 = leitura({ abertos: [linha({}), linha({ id_apartamento: 2, suite: "102", id_historico: 11 })] });
    const p1 = regras.planejar("tout", SP, regras.estadoVazio(), l1, AGORA);
    // Entre as leituras: a suíte 101 passou por SUJO (fechado) e está em LIMPEZA (troca < 30 s não se perde).
    const l2 = leitura({
      abertos: [linha({ id_historico: 14, estado: "LIMPEZA", inicio: "2026-12-02T14:00:20.000" }), linha({ id_apartamento: 2, suite: "102", id_historico: 11 })],
      eventos: [
        linha({ id_historico: 10, fim: "2026-12-02T14:00:00.000" }),
        linha({ id_historico: 11, id_apartamento: 2, suite: "102" }),
        linha({ id_historico: 13, estado: "SUJO", inicio: "2026-12-02T14:00:00.000", fim: "2026-12-02T14:00:20.000" }),
        linha({ id_historico: 14, estado: "LIMPEZA", inicio: "2026-12-02T14:00:20.000" }),
      ],
    });
    const p2 = regras.planejar("tout", SP, p1.novoEstado, l2, "2026-12-02T17:01:00.000Z");
    assert.deepEqual(p2.status.map((s) => [s.id_apartamento, s.estado]), [[1, "LIMPEZA"]]);
    assert.deepEqual(p2.eventos.map((e) => [e.id_historico, e.fim !== null]), [[10, true], [13, true], [14, false]]);
    assert.equal(p2.novoEstado.marca, 14);
  });

  test("suíte que saiu da lista é removida", () => {
    const p1 = regras.planejar("tout", SP, regras.estadoVazio(), leitura({ abertos: [linha({}), linha({ id_apartamento: 2, id_historico: 11 })] }), AGORA);
    const p2 = regras.planejar("tout", SP, p1.novoEstado, leitura({ abertos: [linha({})] }), AGORA);
    assert.deepEqual(p2.remover, [2]);
  });

  test("fuso por unidade: LIV no Equador (−05:00), demais em SP (−03:00)", () => {
    const l = leitura({ abertos: [linha({})] });
    assert.equal(regras.planejar("liv", "America/Guayaquil", regras.estadoVazio(), l, AGORA).status[0].estado_desde, "2026-12-02T10:00:00.000-05:00");
    assert.equal(regras.planejar("lush_lapa", SP, regras.estadoVazio(), l, AGORA).status[0].estado_desde, "2026-12-02T10:00:00.000-03:00");
  });

  test("locação: id_locacao e id_estadia só em LOCADO/CONFERENCIA", () => {
    const l = leitura({ abertos: [linha({ estado: "LOCADO", id_apartamentostate: 700, id_estadia: 690 }), linha({ id_apartamento: 2, estado: "SUJO", id_apartamentostate: 701, id_estadia: 9 })] });
    const p = regras.planejar("tout", SP, regras.estadoVazio(), l, AGORA);
    assert.deepEqual([p.status[0].id_locacao, p.status[0].id_estadia], [700, 690]);
    assert.deepEqual([p.status[1].id_locacao, p.status[1].id_estadia], [null, null]);
  });

  test("estadia em curso: abre, troca o titular, fecha (troca de suíte) e espera o fim", () => {
    const ec = (o) => ({ id_locacao: 700, id_estadia: 700, id_apartamento: 1, id_cliente: null, inicio: "2026-12-02T13:00:00.000", ...o });
    const p1 = regras.planejar("tout", SP, regras.estadoVazio(), leitura({ em_curso: [ec({})] }), AGORA);
    assert.equal(p1.emCurso.length, 1);
    assert.equal(p1.emCurso[0].fim, null);
    // Sem mudança: nada.
    assert.equal(regras.planejar("tout", SP, p1.novoEstado, leitura({ em_curso: [ec({})] }), AGORA).emCurso.length, 0);
    // Titular ligado depois.
    const p2 = regras.planejar("tout", SP, p1.novoEstado, leitura({ em_curso: [ec({ id_cliente: 42 })] }), AGORA);
    assert.deepEqual(p2.emCurso.map((x) => x.id_cliente), [42]);
    assert.deepEqual(regras.pendentesLocacao(p2.novoEstado), [700]);
    // Some dos abertos mas o Automo ainda não deu o fim: continua pendente, nada gravado.
    const p3 = regras.planejar("tout", SP, p2.novoEstado, leitura({}), AGORA);
    assert.equal(p3.emCurso.length, 0);
    assert.deepEqual(regras.pendentesLocacao(p3.novoEstado), [700]);
    // Troca de suíte: a antiga fecha TRANSFERIDA, a nova abre com a MESMA estadia e o mesmo titular.
    const p4 = regras.planejar(
      "tout",
      SP,
      p3.novoEstado,
      leitura({
        em_curso: [ec({ id_locacao: 705, id_apartamento: 2, id_cliente: 42, inicio: "2026-12-02T15:00:00.000" })],
        fechadas: [{ id_locacao: 700, tipo_fim: "TRANSFERIDA", fim: "2026-12-02T15:00:00.000" }],
      }),
      AGORA,
    );
    const fechada = p4.emCurso.find((x) => x.id_locacao === 700);
    const nova = p4.emCurso.find((x) => x.id_locacao === 705);
    assert.deepEqual([fechada.tipo_fim, fechada.fim, fechada.id_cliente], ["TRANSFERIDA", "2026-12-02T15:00:00.000-03:00", 42]);
    assert.deepEqual([nova.id_estadia, nova.id_cliente, nova.fim], [700, 42, null]);
    assert.deepEqual(regras.pendentesLocacao(p4.novoEstado), [705]);
  });

  test("erro vira só a classe (sem mensagem, que pode ter host/usuário)", () => {
    assert.equal(regras.classeDoErro({ code: "57014", message: "canceling statement due to statement timeout" }), "timeout");
    assert.equal(regras.classeDoErro({ name: "UnidadeIndisponivelError", message: "host x" }), "UnidadeIndisponivelError");
    assert.equal(regras.classeDoErro({ code: "42P01", message: 'relation "ops.x" does not exist' }), "pg_42P01");
    assert.equal(regras.classeDoErro(new TypeError("senha=abc")), "TypeError");
  });
});

describe("serviço", () => {
  /** Réplica falsa: cenário por unidade; `null` = unidade fora. */
  function montar(cenarios) {
    const s = new SuiteStatusService();
    s.config = { ...s.config, ativo: true, unidades: Object.keys(cenarios) };
    const d = new DestinoSuitesMemoria();
    s.destino = d;
    let t = Date.parse(AGORA);
    s.agora = () => new Date((t += 30_000));
    s.leitor = async (slug, sql) => {
      if (cenarios[slug] === null) throw Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), { name: "UnidadeIndisponivelError" });
      if (sql === SQL_TEM_ORDEM) return { tem_ordem: true };
      const c = cenarios[slug];
      return { ...leitura(), abertos: c.abertos, eventos: c.eventos ?? [], em_curso: c.em_curso ?? [], fechadas: c.fechadas ?? [] };
    };
    return { s, d };
  }

  test("uma unidade fora não derruba as outras; coleta marca o erro e guarda o último ok", async () => {
    const cen = { tout: { abertos: [linha({})] }, liv: { abertos: [linha({ id_apartamento: 5 })] } };
    const { s, d } = montar(cen);
    let r = await s.rodada();
    assert.deepEqual(r.map((x) => x.ok), [true, true]);
    const okAntes = d.coleta.get("liv").ultima_ok_em;
    cen.liv = null;
    r = await s.rodada();
    assert.deepEqual(r.map((x) => [x.unidade, x.ok]), [["tout", true], ["liv", false]]);
    const c = d.coleta.get("liv");
    assert.equal(c.ok, false);
    assert.equal(c.erro, "UnidadeIndisponivelError");
    assert.equal(c.ultima_ok_em, okAntes);
    assert.equal(d.status.get("tout:1").estado, "LIVRE");
  });

  test("CRM fora: não avança a memória; na volta grava o que faltou", async () => {
    const cen = { tout: { abertos: [linha({})] } };
    const { s, d } = montar(cen);
    await s.rodada();
    d.falhar = true;
    cen.tout = { abertos: [linha({ id_historico: 11, estado: "SUJO" })], eventos: [linha({ id_historico: 10, fim: "2026-12-02T14:00:00.000" }), linha({ id_historico: 11, estado: "SUJO" })] };
    const r = await s.rodada();
    assert.equal(r[0].ok, false);
    d.falhar = false;
    const r2 = await s.rodada();
    assert.deepEqual([r2[0].ok, r2[0].status, r2[0].eventos], [true, 1, 2]);
    assert.equal(d.status.get("tout:1").estado, "SUJO");
  });

  test("restart: recarrega do destino e não regrava o que não mudou (instante, não texto)", async () => {
    const cen = { tout: { abertos: [linha({ estado: "LOCADO", id_apartamentostate: 700 })], em_curso: [{ id_locacao: 700, id_estadia: 700, id_apartamento: 1, id_cliente: 42, inicio: "2026-12-02T13:00:00.000" }] } };
    const { s, d } = montar(cen);
    await s.rodada();
    // O banco devolve as datas em UTC: simula isso no destino.
    for (const v of d.status.values()) v.estado_desde = new Date(v.estado_desde).toISOString();
    for (const v of d.emCurso.values()) v.inicio = new Date(v.inicio).toISOString();
    const s2 = new SuiteStatusService();
    s2.config = s.config;
    s2.destino = d;
    s2.leitor = s.leitor;
    const r = await s2.rodada();
    assert.deepEqual([r[0].status, r[0].eventos, r[0].emCurso], [0, 0, 0]);
  });

  test("leitura em andamento: a rodada seguinte pula a unidade", async () => {
    const { s } = montar({ tout: { abertos: [] } });
    let liberar;
    const lento = s.leitor;
    s.leitor = (slug, sql) => (sql === SQL_TEM_ORDEM ? lento(slug, sql) : new Promise((ok) => (liberar = () => ok(lento(slug, sql)))));
    const primeira = s.rodada();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const segunda = await s.rodada();
    assert.equal(segunda[0].pulou, true);
    liberar();
    assert.equal((await primeira)[0].ok, true);
  });

  test("desligado: o bootstrap não agenda nada nem cria destino", () => {
    const s = new SuiteStatusService();
    s.config = lerConfigSuiteStatus({});
    s.onApplicationBootstrap();
    assert.equal(s.destino, null);
  });
});

// ── Gravador Pg (só com TEST_DATABASE_URL; no CI, o Postgres do job) ─────────
describe("destino Pg", { skip: !process.env.TEST_DATABASE_URL && "sem TEST_DATABASE_URL" }, () => {
  const { ddlOps, DestinoSuitesPg } = require("../lhg-api/dist/suite-status/suite-status.destino.js");
  const schema = `ops_teste_${Math.random().toString(16).slice(2, 10)}`;
  let pg;
  let d;
  const coleta = (o = {}) => ({ unidade: "tout", ultima_leitura_em: AGORA, ultima_ok_em: AGORA, ok: true, erro: null, replay_em: AGORA, wal_em_dia: true, atraso_s: 1, suites: 2, ...o });

  test("DDL sugerido + gravação, releitura, fechamento e coleta", async () => {
    pg = require("pg");
    const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await c.connect();
    await c.query(ddlOps(schema));
    d = new DestinoSuitesPg(process.env.TEST_DATABASE_URL, schema);

    const ec = { id_locacao: 700, id_estadia: 700, id_apartamento: 1, id_cliente: 42, inicio: "2026-12-02T13:00:00.000" };
    const l1 = leitura({ abertos: [linha({ estado: "LOCADO", id_apartamentostate: 700, id_estadia: 700 }), linha({ id_apartamento: 2, suite: "102", id_historico: 11 })], em_curso: [ec] });
    const p1 = regras.planejar("tout", SP, regras.estadoVazio(), l1, AGORA);
    await d.gravar("tout", p1, coleta());

    const e = await d.carregar("tout");
    assert.equal(e.status.size, 2);
    assert.equal(e.marca, 11);
    assert.deepEqual(e.emCurso.get(700).id_cliente, 42);
    // Recarregado (UTC) x leitura (fuso): sem mudança, nada a regravar.
    const p2 = regras.planejar("tout", SP, e, l1, AGORA);
    assert.deepEqual([p2.status.length, p2.eventos.length, p2.emCurso.length], [0, 0, 0]);

    // Checkout: a locação fecha, o evento LOCADO ganha fim, a suíte 2 sai da lista.
    const l3 = leitura({
      abertos: [linha({ id_historico: 12, estado: "SUJO", id_apartamentostate: 701, inicio: "2026-12-02T15:00:00.000" })],
      eventos: [linha({ estado: "LOCADO", id_apartamentostate: 700, id_estadia: 700, fim: "2026-12-02T15:00:00.000" }), linha({ id_historico: 12, estado: "SUJO", id_apartamentostate: 701, inicio: "2026-12-02T15:00:00.000" })],
      fechadas: [{ id_locacao: 700, tipo_fim: "FINALIZADA", fim: "2026-12-02T15:00:00.000" }],
    });
    const p3 = regras.planejar("tout", SP, e, l3, AGORA);
    await d.gravar("tout", p3, coleta({ suites: 1 }));
    const ev = await c.query(`SELECT id_historico::int, fim IS NOT NULL AS fechado FROM ${schema}.suite_evento ORDER BY 1`);
    assert.deepEqual(ev.rows.map((r) => [r.id_historico, r.fechado]), [[10, true], [11, false], [12, false]]);
    const em = await c.query(`SELECT tipo_fim, fim FROM ${schema}.estadia_em_curso WHERE id_locacao = 700`);
    assert.equal(em.rows[0].tipo_fim, "FINALIZADA");
    assert.equal(em.rows[0].fim.toISOString(), "2026-12-02T18:00:00.000Z");
    const st = await c.query(`SELECT id_apartamento FROM ${schema}.suite_status ORDER BY 1`);
    assert.deepEqual(st.rows.map((r) => r.id_apartamento), [1]);

    // Falha na réplica: ok=false, mas ultima_ok_em fica a última boa.
    await d.gravarColeta(coleta({ ultima_leitura_em: "2026-12-02T17:05:00.000Z", ultima_ok_em: null, ok: false, erro: "timeout" }));
    const co = await c.query(`SELECT ok, erro, ultima_ok_em FROM ${schema}.suite_coleta`);
    assert.deepEqual([co.rows[0].ok, co.rows[0].erro, co.rows[0].ultima_ok_em.toISOString()], [false, "timeout", AGORA]);

    await d.fechar();
    await c.query(`DROP SCHEMA ${schema} CASCADE`);
    await c.end();
  });
});

// ── Reservas do dia (SUITE_STATUS_RESERVAS) ─────────────────────────────────
describe("reservas", () => {
  const { janelaReservas, atrasoPeloReplay } = require("../lhg-api/dist/suite-status/suite-status.service.js");
  const base = { categorias: [6, 7], marca: 5, pendentes: [], pendentesLocacao: [], temOrdem: false };
  const res = (o = {}) => ({
    id_reserva: 900, versao: 1, id_apartamento_reservado: 1, categoria_id: 6,
    inicio_previsto: "2026-12-02T15:00:00.000", fim_previsto: "2026-12-02T18:00:00.000",
    periodo: "3 HORAS", origem: "RESERVA_API", id_cliente: 42, id_reserva_externa: "X1",
    cancelada_em: null, no_show: false, id_locacao: null, criada_em: "2026-12-02T14:20:00.000", ...o,
  });

  test("desligado por padrão; a consulta fica IGUAL à de antes", () => {
    assert.equal(lerConfigSuiteStatus({ SUITE_STATUS_LIGADO: "true", CRM_ETL_DATABASE_URL: "x" }).reservas, false);
    assert.equal(lerConfigSuiteStatus({ SUITE_STATUS_RESERVAS: "true" }).reservas, true);
    assert.equal(sqlLeitura(base), sqlLeitura({ ...base, reservas: null }));
    assert.doesNotMatch(sqlLeitura(base), /reserva/);
  });

  test("ligado: janela local, pendentes por id, sem texto livre nem dado pessoal", () => {
    const s = sqlLeitura({ ...base, reservas: { desde: "2026-12-02 05:00:00", ate: "2026-12-03 17:00:00", pendentes: [7, 8] } });
    assert.match(s, /r\.datainicio >= '2026-12-02 05:00:00'::timestamp AND r\.datainicio < '2026-12-03 17:00:00'::timestamp\) OR r\.id IN \(7,8\)/);
    assert.match(s, /AS reservas$/);
    assert.doesNotMatch(s, /observacao|justificativa|pessoa|nome/);
    assert.throws(() => sqlLeitura({ ...base, reservas: { desde: "2026-12-02'; drop", ate: "x", pendentes: [] } }), /janela/);
    assert.throws(() => sqlLeitura({ ...base, reservas: { desde: "2026-12-02 05:00:00", ate: "2026-12-03 17:00:00", pendentes: ["1 OR 1=1"] } }), /não inteiro/);
  });

  test("janela no fuso da unidade (LIV −05:00) e atraso pelo relógio deste servidor", () => {
    const agora = new Date("2026-12-02T17:00:00Z");
    assert.deepEqual(janelaReservas(agora, SP), { desde: "2026-12-02 02:00:00", ate: "2026-12-03 14:00:00" });
    assert.deepEqual(janelaReservas(agora, "America/Guayaquil"), { desde: "2026-12-02 00:00:00", ate: "2026-12-03 12:00:00" });
    assert.equal(atrasoPeloReplay("2026-12-02T16:59:50Z", agora, 608), 10);
    assert.equal(atrasoPeloReplay(null, agora, 608), 608);
  });

  test("grava a nova, ignora a igual, regrava a que mudou (cancelamento, entrada)", () => {
    const AG = "2026-12-02T17:00:00.000Z";
    const p1 = regras.planejarReservas("tout", SP, new Map(), [res()], AG);
    assert.equal(p1.reservas.length, 1);
    assert.equal(p1.reservas[0].inicio_previsto, "2026-12-02T15:00:00.000-03:00");
    assert.equal(regras.planejarReservas("tout", SP, p1.novo, [res()], AG).reservas.length, 0);
    const canc = regras.planejarReservas("tout", SP, p1.novo, [res({ versao: 2, cancelada_em: "2026-12-02T16:10:00.000" })], AG);
    assert.equal(canc.reservas[0].cancelada_em, "2026-12-02T16:10:00.000-03:00");
    const entrou = regras.planejarReservas("tout", SP, canc.novo, [res({ versao: 3, cancelada_em: "2026-12-02T16:10:00.000", id_locacao: 777 })], AG);
    assert.equal(entrou.reservas[0].id_locacao, 777);
  });

  test("a que sai da janela tem a última versão gravada e deixa de ser acompanhada", () => {
    const AG = "2026-12-02T17:00:00.000Z";
    const p1 = regras.planejarReservas("tout", SP, new Map(), [res()], AG);
    // Remarcada para depois de amanhã (fora de agora+24 h): grava a mudança e sai das pendentes.
    const p2 = regras.planejarReservas("tout", SP, p1.novo, [res({ versao: 2, inicio_previsto: "2026-12-05T15:00:00.000" })], AG);
    assert.equal(p2.reservas.length, 1);
    assert.equal(p2.novo.size, 0);
  });

  test("serviço: flag desligada não lê nem grava reservas; ligada grava só mudanças", async () => {
    const montar = (ligado) => {
      const s = new SuiteStatusService();
      s.config = { ...s.config, ativo: true, reservas: ligado, unidades: ["tout"] };
      const d = new DestinoSuitesMemoria();
      s.destino = d;
      s.agora = () => new Date("2026-12-02T17:00:00Z");
      const sqls = [];
      s.leitor = async (slug, sql) => {
        if (sql === SQL_TEM_ORDEM) return { tem_ordem: true };
        sqls.push(sql);
        return { ...leitura({ abertos: [linha({})] }), ...(sql.includes("AS reservas") ? { reservas: [res()] } : {}) };
      };
      return { s, d, sqls };
    };
    const off = montar(false);
    await off.s.rodada();
    assert.equal(off.d.reservas.size, 0);
    assert.doesNotMatch(off.sqls[0], /reserva/);
    const on = montar(true);
    const r1 = await on.s.rodada();
    assert.equal(on.d.reservas.get("tout:900").origem, "RESERVA_API");
    assert.equal(r1[0].ok, true);
    const antes = on.d.gravacoes;
    await on.s.rodada();
    assert.equal(on.d.gravacoes, antes + 1); // só a coleta (batida de vida); a reserva igual não é regravada
    assert.equal(on.d.reservas.size, 1);
  });
});

describe("destino Pg: reserva_do_dia", { skip: !process.env.TEST_DATABASE_URL && "sem TEST_DATABASE_URL" }, () => {
  test("grava, regrava a mudança e recarrega (só com a flag)", async () => {
    const pg = require("pg");
    const { ddlOps, DestinoSuitesPg } = require("../lhg-api/dist/suite-status/suite-status.destino.js");
    const schema = `ops_res_${Math.random().toString(16).slice(2, 10)}`;
    const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await c.connect();
    await c.query(ddlOps(schema));
    const d = new DestinoSuitesPg(process.env.TEST_DATABASE_URL, schema);
    const agora = new Date();
    const local = (ms) => new Date(agora.getTime() + ms - 3 * 3600_000).toISOString().replace("Z", "").replace("T", "T");
    const linhaRes = { id_reserva: 900, versao: 1, id_apartamento_reservado: 1, categoria_id: 6, inicio_previsto: local(3600_000), fim_previsto: local(4 * 3600_000), periodo: "3 HORAS", origem: "RESERVA_API", id_cliente: 42, id_reserva_externa: "X1", cancelada_em: null, no_show: false, id_locacao: null, criada_em: local(-600_000) };
    const coleta = { unidade: "tout", ultima_leitura_em: agora.toISOString(), ultima_ok_em: agora.toISOString(), ok: true, erro: null, replay_em: null, wal_em_dia: true, atraso_s: 0, suites: 0 };
    const p1 = regras.planejar("tout", SP, regras.estadoVazio(), leitura({ reservas: [linhaRes] }), agora.toISOString());
    await d.gravar("tout", p1, coleta);
    const e = await d.carregar("tout", true);
    assert.equal(e.reservas.get(900).origem, "RESERVA_API");
    assert.equal((await d.carregar("tout", false)).reservas.size, 0);
    // Recarregada (UTC) x leitura (fuso): sem mudança, nada a regravar.
    assert.equal(regras.planejar("tout", SP, e, leitura({ reservas: [linhaRes] }), agora.toISOString()).reservas.length, 0);
    const p2 = regras.planejar("tout", SP, e, leitura({ reservas: [{ ...linhaRes, versao: 2, id_locacao: 777 }] }), agora.toISOString());
    await d.gravar("tout", p2, coleta);
    const r = await c.query(`SELECT id_locacao::int, versao FROM ${schema}.reserva_do_dia`);
    assert.deepEqual([r.rows.length, r.rows[0].id_locacao, r.rows[0].versao], [1, 777, 2]);
    await d.fechar();
    await c.query(`DROP SCHEMA ${schema} CASCADE`);
    await c.end();
  });
});

// ── Acompanhantes da estadia em curso (coluna ids_acompanhantes) ────────────
describe("acompanhantes", () => {
  const ec = (o) => ({ id_locacao: 700, id_estadia: 700, id_apartamento: 1, id_cliente: 42, inicio: "2026-12-02T13:00:00.000", ...o });

  test("consulta: ids da estadia inteira (todas as pernas), sem o titular, só ids", () => {
    const sql = sqlLeitura({ categorias: [6], marca: 1, pendentes: [], pendentesLocacao: [], temOrdem: false });
    assert.match(sql, /AS ids_acompanhantes/);
    assert.match(sql, /FROM sobe s2 JOIN col_locacaoapartamento_cliente x ON x\.id_locacaoapartamento = s2\.atual/);
    assert.match(sql, /x\.id_cliente IS DISTINCT FROM t\.id_cliente/);
    assert.doesNotMatch(sql, /nome|cpf|documento|telefone|email/i);
  });

  test("normaliza: distintos, em ordem; vazio vira null", () => {
    assert.deepEqual(regras.normalizarIds(["9", 3, 3]), [3, 9]);
    assert.equal(regras.normalizarIds([]), null);
    assert.equal(regras.normalizarIds(null), null);
  });

  test("regras: grava ao abrir, regrava quando entra/sai acompanhante, ignora a mesma lista em outra ordem", () => {
    const p1 = regras.planejar("tout", SP, regras.estadoVazio(), leitura({ em_curso: [ec({ ids_acompanhantes: [77] })] }), AGORA);
    assert.deepEqual(p1.emCurso.map((x) => [x.id_cliente, x.ids_acompanhantes]), [[42, [77]]]);
    assert.equal(regras.planejar("tout", SP, p1.novoEstado, leitura({ em_curso: [ec({ ids_acompanhantes: [77] })] }), AGORA).emCurso.length, 0);
    const p2 = regras.planejar("tout", SP, p1.novoEstado, leitura({ em_curso: [ec({ ids_acompanhantes: [88, 77] })] }), AGORA);
    assert.deepEqual(p2.emCurso.map((x) => x.ids_acompanhantes), [[77, 88]]);
    assert.equal(regras.planejar("tout", SP, p2.novoEstado, leitura({ em_curso: [ec({ ids_acompanhantes: [77, 88] })] }), AGORA).emCurso.length, 0);
    const p3 = regras.planejar("tout", SP, p2.novoEstado, leitura({ em_curso: [ec({ ids_acompanhantes: [] })] }), AGORA);
    assert.deepEqual(p3.emCurso.map((x) => x.ids_acompanhantes), [null]);
  });

  function montar(cen, colunaAcompanhantes) {
    const s = new SuiteStatusService();
    s.config = { ...s.config, ativo: true, unidades: Object.keys(cen) };
    const d = new DestinoSuitesMemoria();
    d.colunaAcompanhantes = colunaAcompanhantes;
    s.destino = d;
    let t = Date.parse(AGORA);
    s.agora = () => new Date((t += 30_000));
    s.leitor = async (slug, sql) => {
      if (sql === SQL_TEM_ORDEM) return { tem_ordem: true };
      const c = cen[slug];
      return { ...leitura(), abertos: c.abertos, em_curso: c.em_curso };
    };
    return { s, d };
  }

  test("serviço: destino SEM a coluna grava como antes (só titular), sem regravar a cada rodada; quando a coluna aparece, regrava as abertas com acompanhantes", async () => {
    const cen = { tout: { abertos: [linha({ estado: "LOCADO", id_apartamentostate: 700 })], em_curso: [ec({ ids_acompanhantes: [77] })] } };
    const { s, d } = montar(cen, false);
    let r = await s.rodada();
    assert.deepEqual([r[0].ok, r[0].emCurso], [true, 1]);
    assert.deepEqual([d.emCurso.get("tout:700").id_cliente, d.emCurso.get("tout:700").ids_acompanhantes], [42, null]);
    r = await s.rodada();
    assert.deepEqual([r[0].ok, r[0].emCurso], [true, 0]);
    // O CRM cria a coluna com o coletor rodando.
    d.colunaAcompanhantes = true;
    r = await s.rodada();
    assert.deepEqual([r[0].ok, r[0].emCurso], [true, 1]);
    assert.deepEqual(d.emCurso.get("tout:700").ids_acompanhantes, [77]);
    r = await s.rodada();
    assert.deepEqual([r[0].ok, r[0].status, r[0].eventos, r[0].emCurso], [true, 0, 0, 0]);
  });

  test("serviço: estadia sem acompanhante (LIV/Altana) fica null e não gera regravação", async () => {
    const cen = { liv: { abertos: [linha({ estado: "LOCADO", id_apartamentostate: 700 })], em_curso: [ec({ ids_acompanhantes: [] })] } };
    const { s, d } = montar(cen, true);
    await s.rodada();
    assert.equal(d.emCurso.get("liv:700").ids_acompanhantes, null);
    const r = await s.rodada();
    assert.equal(r[0].emCurso, 0);
  });
});

describe("destino Pg: ids_acompanhantes", { skip: !process.env.TEST_DATABASE_URL && "sem TEST_DATABASE_URL" }, () => {
  test("sem a coluna grava como antes; com a coluna grava, recarrega e não regrava", async () => {
    const { ddlOps, DestinoSuitesPg } = require("../lhg-api/dist/suite-status/suite-status.destino.js");
    const pg = require("pg");
    const schema = `ops_teste_${Math.random().toString(16).slice(2, 10)}`;
    const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await c.connect();
    await c.query(ddlOps(schema));
    // Destino ainda SEM a coluna (como em produção antes da migration do CRM).
    await c.query(`ALTER TABLE ${schema}.estadia_em_curso DROP COLUMN ids_acompanhantes`);
    const coleta = { unidade: "tout", ultima_leitura_em: AGORA, ultima_ok_em: AGORA, ok: true, erro: null, replay_em: AGORA, wal_em_dia: true, atraso_s: 1, suites: 1 };
    const ec = { id_locacao: 700, id_estadia: 700, id_apartamento: 1, id_cliente: 42, inicio: "2026-12-02T13:00:00.000", ids_acompanhantes: [88, 77] };
    const l = leitura({ abertos: [linha({ estado: "LOCADO", id_apartamentostate: 700, id_estadia: 700 })], em_curso: [ec] });

    const d1 = new DestinoSuitesPg(process.env.TEST_DATABASE_URL, schema);
    assert.equal(await d1.acompanhantes(), false);
    await d1.gravar("tout", regras.planejar("tout", SP, regras.estadoVazio(), l, AGORA), coleta);
    const e1 = await d1.carregar("tout", false, false);
    assert.deepEqual([e1.emCurso.get(700).id_cliente, e1.emCurso.get(700).ids_acompanhantes], [42, null]);
    await d1.fechar();

    // O CRM cria a coluna; um destino novo (ou depois de 5 min) a enxerga.
    await c.query(`ALTER TABLE ${schema}.estadia_em_curso ADD COLUMN ids_acompanhantes bigint[]`);
    const d2 = new DestinoSuitesPg(process.env.TEST_DATABASE_URL, schema);
    assert.equal(await d2.acompanhantes(), true);
    const e2 = await d2.carregar("tout", false, true);
    const p = regras.planejar("tout", SP, e2, l, AGORA);
    assert.equal(p.emCurso.length, 1);
    await d2.gravar("tout", p, coleta);
    const row = await c.query(`SELECT ids_acompanhantes::text AS a FROM ${schema}.estadia_em_curso WHERE id_locacao = 700`);
    assert.equal(row.rows[0].a, "{77,88}");
    const e3 = await d2.carregar("tout", false, true);
    assert.deepEqual(e3.emCurso.get(700).ids_acompanhantes, [77, 88]);
    assert.equal(regras.planejar("tout", SP, e3, l, AGORA).emCurso.length, 0);

    await d2.fechar();
    await c.query(`DROP SCHEMA ${schema} CASCADE`);
    await c.end();
  });
});
