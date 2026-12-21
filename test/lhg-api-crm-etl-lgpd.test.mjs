// LGPD no ETL do CRM: quem pediu exclusão não tem os dados regravados.
// - raw.clientes: sem linha (noite, sob demanda e sync do aniversário);
// - raw.pessoas_estadia: a linha FICA (conta qtd_pessoas/titular), sem atributo pessoal;
// - raw.reservas: hashes pessoais nulos e sem fila da carga sob demanda;
// - falha ao ler as exclusões: fail-closed SÓ da unidade.
// Pool do Automo FALSO e destino em MEMÓRIA; CPFs GERADOS aqui, nomes/telefones
// fictícios. Rodar depois do build.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(new URL("../lhg-api/package.json", import.meta.url));
require("reflect-metadata");
const { Logger } = require("@nestjs/common");
const cfgm = require("../lhg-api/dist/crm-etl/crm-etl.config.js");
const tr = require("../lhg-api/dist/crm-etl/crm-etl.transformar.js");
const dst = require("../lhg-api/dist/crm-etl/crm-etl.destino.js");
const sqlm = require("../lhg-api/dist/crm-etl/crm-etl.sql.js");
const lgpd = require("../lhg-api/dist/crm-etl/crm-etl.lgpd.js");
const sd = require("../lhg-api/dist/crm-etl/crm-etl.sob-demanda.js");
const { CrmEtlService } = require("../lhg-api/dist/crm-etl/crm-etl.service.js");
const { getTenant } = require("../lhg-api/dist/tenant/tenant.registry.js");

const CHAVE = { id: "k1", segredo: crypto.randomBytes(32).toString("hex") };
const config = (extra = {}) =>
  cfgm.lerConfigCrmEtl({ CRM_ETL_DATABASE_URL: "postgres://falso", CRM_DOC_HMAC_KEYS: `k1:${CHAVE.segredo}`, ...extra });
const ms = (iso) => Date.parse(iso);

/** CPF válido GERADO (9 dígitos aleatórios + DV). */
function cpfGerado() {
  for (;;) {
    const b = Array.from({ length: 9 }, () => crypto.randomInt(10));
    const dv = (arr) => {
      const n = arr.length;
      const s = arr.reduce((acc, d, i) => acc + d * (n + 1 - i), 0);
      const r = (s * 10) % 11;
      return r === 10 ? 0 : r;
    };
    b.push(dv(b));
    b.push(dv(b));
    const d = b.join("");
    if (!/^(\d)\1{10}$/.test(d)) return d;
  }
}

const UN = tr.unidadeCrm("tout");
const hashDe = (cpf) => tr.hashDoc(UN, CHAVE, cpf).doc_hash;
const SEM_EXCLUIDOS = () => ({ clientes: new Set(), docHashes: new Set() });

const ESTADIA = (o = {}) => ({
  id_locacao: "5001", raiz: "5001", cadeia: ["5001"],
  chegada: "2026-11-22T10:00:00.000", ini: "2026-11-22T10:00:00.000", fim: "2026-11-22T12:00:00.000",
  perm: "200.00", ocup: "0", descv: "0", gorjeta: "0", tipo_desc: null, ocupantes: 3,
  categoria_id: 6, categoria: "LUXO", suite: "101", funcionario: 7, meios: ["PIX"], meios_dep: null,
  ...o,
});
const PESSOA = (id, ordem, cpf, o = {}) => ({
  loc: "5001", id_cliente: id, ordem, id_pessoa: `8${id}`, doc: cpf,
  celular: "(11) 90000-0001", telefone1: null, telefone2: null, email: "ficticio@example.com",
  sexo: "MASCULINO", primeiro_nome: "Ficticio", ano_nascimento: 1985, cadastro_em: "2025-01-01T12:00:00Z", ...o,
});
const RESERVA = (id, cliente, cpf, o = {}) => ({
  id_reserva: id, loc: null, id_cliente: cliente, canal: "SITE", criada: "2026-11-20T09:00:00.000",
  inicio: "2026-11-25T14:00:00.000", cancelada: null, no_show: false, periodo: "PERNOITE", valor: "300.00",
  qtd_hospedes: 2, doc: cpf, programada_guia: false, valor_pago_site: null, ...o,
});

/** 901 titular, 902 e 903 acompanhantes, cada um com CPF próprio. */
function cenario() {
  const cpf = { 901: cpfGerado(), 902: cpfGerado(), 903: cpfGerado() };
  return {
    cpf,
    entrada: (excluidos) => ({
      tenant: getTenant("tout"),
      chave: CHAVE,
      estadias: [ESTADIA()],
      pessoas: [PESSOA("901", 1, cpf[901]), PESSOA("902", 2, cpf[902]), PESSOA("903", 3, cpf[903])],
      itens: [],
      reservas: [RESERVA("70", "901", cpf[901], { loc: "5001" }), RESERVA("71", "903", cpf[903])],
      tabelas: new Map(),
      ...(excluidos ? { excluidos } : {}),
    }),
  };
}

const porCliente = (lote, id) => lote.pessoas.find((p) => p.id_cliente === id);
const ANONIMA = { id_pessoa: null, doc_hash: null, doc_tipo: null, doc_key_id: null, tem_telefone: false, tem_email: false };
const campos = (p) => ({
  id_pessoa: p.id_pessoa, doc_hash: p.doc_hash, doc_tipo: p.doc_tipo, doc_key_id: p.doc_key_id,
  tem_telefone: p.tem_telefone, tem_email: p.tem_email,
});

describe("estaExcluido", () => {
  test("por id_cliente ou por doc_hash; nada excluído não casa", () => {
    const ex = { clientes: new Set(["10"]), docHashes: new Set(["abc"]) };
    assert.equal(lgpd.estaExcluido("10", null, ex), true);
    assert.equal(lgpd.estaExcluido("11", "abc", ex), true);
    assert.equal(lgpd.estaExcluido("11", null, ex), false);
    assert.equal(lgpd.estaExcluido(null, null, ex), false);
    assert.equal(lgpd.estaExcluido("10", null, SEM_EXCLUIDOS()), false);
  });
});

describe("transformar com exclusões LGPD", () => {
  test("excluído por id_cliente (o titular): sem raw.clientes; a linha de pessoas fica anonimizada e qtd_pessoas não muda", () => {
    const { entrada } = cenario();
    const base = tr.transformar(entrada());
    const lote = tr.transformar(entrada({ clientes: new Set(["901"]), docHashes: new Set() }));
    assert.deepEqual(lote.clientes.map((c) => c.id_cliente).sort(), ["902", "903"]);
    const p = porCliente(lote, "901");
    assert.deepEqual([p.papel, p.ordem, p.id_cliente], ["titular", 1, "901"]);
    assert.deepEqual(campos(p), ANONIMA);
    assert.equal(lote.estadias[0].qtd_pessoas, 3);
    assert.equal(lote.estadias[0].qtd_pessoas, base.estadias[0].qtd_pessoas);
    assert.deepEqual(lote.checksums, base.checksums);
    // os outros ficam como estavam
    assert.deepEqual(porCliente(lote, "902"), porCliente(base, "902"));
    assert.equal(lote.idsExcluidos.length, 1);
    assert.equal(tr.transformar(entrada()).idsExcluidos.length, 0);
  });

  test("excluído por doc_hash (da exclusão sem unidade), calculado com a chave atual", () => {
    const { entrada, cpf } = cenario();
    const lote = tr.transformar(entrada({ clientes: new Set(), docHashes: new Set([hashDe(cpf[902])]) }));
    assert.deepEqual(lote.clientes.map((c) => c.id_cliente).sort(), ["901", "903"]);
    const p = porCliente(lote, "902");
    assert.deepEqual([p.papel, p.ordem], ["acompanhante", 2]);
    assert.deepEqual(campos(p), ANONIMA);
    assert.equal(lote.estadias[0].qtd_pessoas, 3);
    // a reserva de 901 não é afetada
    assert.ok(lote.reservas.find((r) => r.id_reserva === "70").doc_hash);
  });

  test("reserva de excluído: hashes nulos (id_cliente fica); a de quem não é excluído segue igual", () => {
    const { entrada, cpf } = cenario();
    const base = tr.transformar(entrada());
    const lote = tr.transformar(entrada({ clientes: new Set(["901"]), docHashes: new Set() }));
    const r70 = lote.reservas.find((r) => r.id_reserva === "70");
    assert.deepEqual([r70.id_cliente, r70.doc_hash, r70.doc_tipo, r70.doc_key_id], ["901", null, null, null]);
    assert.deepEqual(lote.reservas.find((r) => r.id_reserva === "71"), base.reservas.find((r) => r.id_reserva === "71"));
    // por doc_hash, mesmo com id_cliente diferente do da exclusão
    const porHash = tr.transformar({ ...entrada({ clientes: new Set(), docHashes: new Set([hashDe(cpf[903])]) }) });
    assert.equal(porHash.reservas.find((r) => r.id_reserva === "71").doc_hash, null);
    assert.deepEqual(porHash.idsExcluidos.sort(), ["903"]);
  });

  test("sem exclusões o lote é IDÊNTICO ao de antes (regressão)", () => {
    const { entrada } = cenario();
    const a = tr.transformar(entrada());
    const b = tr.transformar(entrada(SEM_EXCLUIDOS()));
    assert.deepEqual(b, a);
    assert.equal(a.clientes.length, 3);
    assert.ok(a.pessoas.every((p) => p.doc_hash && p.tem_telefone && p.tem_email && p.id_pessoa));
    assert.equal(dst.contar(a).excluidos_lgpd, 0);
  });
});

// ── Agendador (pool falso + destino em memória) ──────────────────────────────
function poolFalso({ estadias = [], pessoas = [], reservasNoite = [], reservasIntradia = [], nascimentos = [] } = {}) {
  return {
    leituras: [],
    async query(_slug, sql) {
      if (/has_table_privilege/.test(sql)) return [{ tem_ordem: true, pode_tabela: false, pode_pacotes: false }];
      return [];
    },
    async queryWithParams(slug, sql, params) {
      this.leituras.push(slug);
      if (sql.includes("WITH RECURSIVE fin")) return estadias.filter((e) => e.fim >= params[0] && e.fim < params[1]);
      if (sql === sqlm.sqlPessoas(true)) return pessoas;
      if (sql === sqlm.SQL_RESERVAS) return params[0].length ? reservasNoite : reservasIntradia;
      if (sql === sqlm.SQL_NASCIMENTOS) return nascimentos;
      if (sql === sqlm.SQL_COLABORADORES) return [];
      return [];
    },
  };
}
const NOITE = ms("2026-11-24T03:00:00-03:00");
const servico = (pool, d, unidades = "tout", extra = {}) => {
  const s = new CrmEtlService(pool, d, config({ CRM_ETL_UNIDADES: unidades, CRM_ETL_BACKFILL_DESDE: "2026-11-20", ...extra }));
  s.relogio = () => NOITE;
  return s;
};

describe("ETL da noite com exclusões LGPD (destino em memória)", () => {
  const pool = (c) =>
    poolFalso({
      estadias: [ESTADIA()],
      pessoas: [PESSOA("901", 1, c.cpf[901]), PESSOA("902", 2, c.cpf[902]), PESSOA("903", 3, c.cpf[903])],
      reservasNoite: [RESERVA("70", "901", c.cpf[901], { loc: "5001" })],
    });

  test("por id_cliente em raw.lgpd_exclusoes: sem raw.clientes, pessoas anonimizada, contagem excluidos_lgpd", async () => {
    const c = cenario();
    const d = new dst.DestinoMemoria();
    d.exclusoesLgpd.push({ unidade: "tout", id_cliente: "901", doc_hash: null });
    await servico(pool(c), d).ciclo(NOITE);
    assert.deepEqual(d.linhas("clientes").map((x) => x.id_cliente).sort(), ["902", "903"]);
    const p = d.linhas("pessoas_estadia").find((x) => x.id_cliente === "901");
    assert.deepEqual([p.papel, ...Object.values(campos(p))], ["titular", null, null, null, null, false, false]);
    assert.equal(d.linhas("estadias")[0].qtd_pessoas, 3);
    assert.equal(d.linhas("reservas")[0].doc_hash, null);
    const ok = d.runs.find((r) => r.status === "ok");
    assert.equal(ok.contagens.excluidos_lgpd, 1);
    assert.equal(ok.contagens.clientes, 2);
  });

  test("por doc_hash com unidade nula: o mesmo resultado; exclusão de OUTRA unidade não vale", async () => {
    const c = cenario();
    const d = new dst.DestinoMemoria();
    d.exclusoesLgpd.push({ unidade: null, id_cliente: null, doc_hash: hashDe(c.cpf[902]) });
    d.exclusoesLgpd.push({ unidade: "altana", id_cliente: "903", doc_hash: null });
    await servico(pool(c), d).ciclo(NOITE);
    assert.deepEqual(d.linhas("clientes").map((x) => x.id_cliente).sort(), ["901", "903"]);
    const p = d.linhas("pessoas_estadia").find((x) => x.id_cliente === "902");
    assert.deepEqual(Object.values(campos(p)), [null, null, null, null, false, false]);
  });

  test("por clientes.excluido_lgpd_em: a linha existente não é tocada e o cliente não é regravado", async () => {
    const c = cenario();
    const d = new dst.DestinoMemoria();
    d.tabelas.set("clientes", new Map([["tout|903", { unidade: "tout", id_cliente: "903", id_pessoa: null, tem_telefone: false, tem_email: false, excluido_lgpd_em: "2026-11-01T00:00:00Z" }]]));
    await servico(pool(c), d).ciclo(NOITE);
    const cli = d.linhas("clientes").find((x) => x.id_cliente === "903");
    assert.deepEqual([cli.id_pessoa, cli.tem_telefone, cli.excluido_lgpd_em], [null, false, "2026-11-01T00:00:00Z"]);
    assert.deepEqual(d.linhas("clientes").map((x) => x.id_cliente).sort(), ["901", "902", "903"]);
    const p = d.linhas("pessoas_estadia").find((x) => x.id_cliente === "903");
    assert.equal(p.doc_hash, null);
  });

  test("coluna excluido_lgpd_em ausente (42703): a fonte é ignorada, o resto do conjunto vale", async () => {
    const c = cenario();
    const d = new dst.DestinoMemoria();
    d.semColunaExcluido = true;
    d.exclusoesLgpd.push({ unidade: "tout", id_cliente: "901", doc_hash: null });
    await servico(pool(c), d).ciclo(NOITE);
    assert.deepEqual(d.linhas("clientes").map((x) => x.id_cliente).sort(), ["902", "903"]);
  });

  test("sem exclusão nenhuma: tudo gravado como antes (regressão)", async () => {
    const c = cenario();
    const d = new dst.DestinoMemoria();
    await servico(pool(c), d).ciclo(NOITE);
    assert.equal(d.linhas("clientes").length, 3);
    assert.ok(d.linhas("pessoas_estadia").every((p) => p.doc_hash && p.tem_telefone && p.id_pessoa));
    assert.equal(d.runs.find((r) => r.status === "ok").contagens.excluidos_lgpd, 0);
  });

  test("falha ao ler as exclusões: a unidade NÃO grava, avisa sem dado pessoal e as outras unidades seguem", async () => {
    const c = cenario();
    const d = new dst.DestinoMemoria();
    const original = d.excluidosLgpd.bind(d);
    d.excluidosLgpd = async (un) => {
      if (un === "tout") throw Object.assign(new Error(`falhou com o CPF ${c.cpf[901]}`), { code: "42P01" });
      return original(un);
    };
    const avisos = [];
    const orig = Logger.prototype.warn;
    Logger.prototype.warn = function (m) { avisos.push(String(m)); };
    try {
      const p = pool(c);
      await servico(p, d, "tout,altana").ciclo(NOITE);
      assert.equal(d.linhas("estadias").filter((x) => x.unidade === "tout").length, 0);
      assert.equal(d.linhas("clientes").filter((x) => x.unidade === "tout").length, 0);
      assert.equal(d.runs.filter((r) => r.unidade === "tout").length, 0);
      assert.ok(d.linhas("estadias").some((x) => x.unidade === "altana"), "a próxima unidade grava");
      assert.ok(!p.leituras.includes("tout"), "nem lê o Automo da unidade com falha");
    } finally {
      Logger.prototype.warn = orig;
    }
    assert.ok(avisos.some((m) => m.startsWith("crm_etl.lgpd_indisponivel unidade=tout")));
    assert.ok(avisos.every((m) => !m.includes(c.cpf[901])), "nenhum dado pessoal no aviso");
  });
});

describe("carga intradia de reservas com exclusões LGPD", () => {
  const FORA_DA_JANELA = ms("2026-12-15T14:00:00-03:00");

  test("reserva do excluído (por id e por doc_hash) sai anonimizada e NÃO entra na fila; a dos demais entra", async () => {
    const c = cenario();
    const pool = poolFalso({
      reservasIntradia: [
        RESERVA("70", "901", c.cpf[901]),
        RESERVA("71", "903", c.cpf[903]),
        RESERVA("72", "905", c.cpf[902]), // id diferente, mas o CPF é de quem pediu exclusão
        RESERVA("73", "906", cpfGerado()),
      ],
    });
    const d = new dst.DestinoMemoria();
    d.exclusoesLgpd.push({ unidade: "tout", id_cliente: "901", doc_hash: null });
    d.exclusoesLgpd.push({ unidade: null, id_cliente: null, doc_hash: hashDe(c.cpf[902]) });
    const s = servico(pool, d, "tout", { CRM_ETL_UNIDADES: "tout" });
    const fila = new sd.FilaClientesNovos();
    fila.ativa = true;
    s.fila = fila;
    s.relogio = () => FORA_DA_JANELA;
    await s.cicloReservas(FORA_DA_JANELA);
    const r = (id) => d.linhas("reservas").find((x) => x.id_reserva === id);
    for (const id of ["70", "72"]) assert.deepEqual([r(id).doc_hash, r(id).doc_tipo, r(id).doc_key_id], [null, null, null], id);
    assert.equal(r("70").id_cliente, "901");
    assert.ok(r("71").doc_hash && r("73").doc_hash);
    assert.deepEqual(fila.tirar("tout", 50).sort(), [903, 906]);
  });

  test("falha ao ler as exclusões: nada é gravado nem enfileirado", async () => {
    const c = cenario();
    const pool = poolFalso({ reservasIntradia: [RESERVA("70", "901", c.cpf[901])] });
    const d = new dst.DestinoMemoria();
    d.falharExclusoes = true;
    const s = servico(pool, d, "tout");
    const fila = new sd.FilaClientesNovos();
    fila.ativa = true;
    s.fila = fila;
    const orig = Logger.prototype.warn;
    Logger.prototype.warn = () => undefined;
    try {
      s.relogio = () => FORA_DA_JANELA;
      await s.cicloReservas(FORA_DA_JANELA);
    } finally {
      Logger.prototype.warn = orig;
    }
    assert.equal(d.linhas("reservas").length, 0);
    assert.equal(fila.tamanho("tout"), 0);
    assert.equal(pool.leituras.length, 0);
  });
});

describe("sync do aniversário (F4) com exclusões LGPD", () => {
  test("o excluído não tem dia/mês atualizado nem limpo; os demais seguem", async () => {
    const pool = poolFalso({
      nascimentos: [
        { id_cliente: "901", mes_nascimento: 7, dia_nascimento: 9 }, // excluído: não atualiza
        { id_cliente: "902", mes_nascimento: 3, dia_nascimento: 4 },
      ],
    });
    const d = new dst.DestinoMemoria();
    d.tabelas.set("clientes", new Map([
      ["tout|901", { unidade: "tout", id_cliente: "901", mes_nascimento: null, dia_nascimento: null }],
      ["tout|902", { unidade: "tout", id_cliente: "902", mes_nascimento: null, dia_nascimento: null }],
      ["tout|903", { unidade: "tout", id_cliente: "903", mes_nascimento: 1, dia_nascimento: 1 }], // excluído sem data na leitura: não limpa
      ["tout|904", { unidade: "tout", id_cliente: "904", mes_nascimento: 2, dia_nascimento: 2 }], // não excluído sem data: limpa
    ]));
    d.exclusoesLgpd.push({ unidade: "tout", id_cliente: "901", doc_hash: null });
    d.exclusoesLgpd.push({ unidade: "tout", id_cliente: "903", doc_hash: null });
    await servico(pool, d).ciclo(NOITE);
    const cli = (id) => d.tabelas.get("clientes").get(`tout|${id}`);
    assert.deepEqual([cli("901").mes_nascimento, cli("901").dia_nascimento], [null, null]);
    assert.deepEqual([cli("902").mes_nascimento, cli("902").dia_nascimento], [3, 4]);
    assert.deepEqual([cli("903").mes_nascimento, cli("903").dia_nascimento], [1, 1]);
    assert.deepEqual([cli("904").mes_nascimento, cli("904").dia_nascimento], [null, null]);
  });
});

describe("carga sob demanda com exclusões LGPD", () => {
  const CHAVES = {
    hmac: CHAVE,
    aes: { id: "a1", chave: crypto.randomBytes(32) },
  };
  const linha = (id, cpf) => ({
    id_cliente: id, id_pessoa: `8${id}`, versao: 1, nome: "Pessoa Ficticia", primeiro_nome: "Pessoa", doc: cpf,
    celular: "(11) 90000-0001", telefone1: null, telefone2: null, email: "ficticio@example.com",
    sexo: "FEMININO", ano_nascimento: 1990, cadastro_em: "2025-01-01T12:00:00Z",
  });

  test("excluído por id ou por doc_hash: nem raw.clientes nem raw.clientes_pii; os outros entram", () => {
    const a = cpfGerado();
    const b = cpfGerado();
    const e = cpfGerado();
    const ex = { clientes: new Set(["101"]), docHashes: new Set([hashDe(e)]) };
    const lote = sd.montarLoteSobDemanda("tout", 4, 0, [linha("101", a), linha("102", b), linha("103", e), linha("104", cpfGerado())], CHAVES, ex);
    assert.deepEqual(lote.clientes.map((x) => x.id_cliente), ["102", "104"]);
    assert.deepEqual(lote.pii.map((x) => x.id_cliente), ["102", "104"]);
    assert.equal(lote.contagens.excluidos_lgpd, 2);
    assert.equal(lote.contagens.clientes, 2);
  });
});
