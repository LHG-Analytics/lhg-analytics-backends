/**
 * Linhas do Automo → linhas do schema `raw` do CRM (função PURA, testável sem
 * banco). Aqui o documento vira doc_hash e os contatos viram booleanos: o que
 * sai desta função é tudo o que o CRM recebe — sem nome, sem CPF/cédula, sem
 * telefone, sem e-mail.
 */
import * as moment from 'moment-timezone';
import { TenantConfig } from '../tenant/tenant.interfaces';
import { docHash, normalizarDocumento, TipoDocumento } from './crm-etl.doc';
import { estaExcluido, ExcluidosLgpd } from './crm-etl.lgpd';
import { ehPacote, grupoDoItem } from './crm-etl.grupos';
import { FonteGenero, Genero, generoDe } from './crm-etl.genero';
import { MotivoExclusao, motivoExclusao } from './crm-etl.motivo';
import { escolherTelefones, hmacHex, mensagemEmail, mensagemTel, normalizarEmail } from './crm-etl.pii';

export interface UnidadeCrm {
  slug: string;
  moeda: 'BRL' | 'USD';
  fuso: string;
  pais: 'BR' | 'EC';
}

export function unidadeCrm(slug: string): UnidadeCrm {
  return slug === 'liv'
    ? { slug, moeda: 'USD', fuso: 'America/Guayaquil', pais: 'EC' }
    : { slug, moeda: 'BRL', fuso: 'America/Sao_Paulo', pais: 'BR' };
}

/** Início do dia comercial (06:00–05:59), o mesmo dos KPIs do Analytics. */
export const HORA_DIA_COMERCIAL = 6;

// ── Linhas do Automo (o que as consultas de crm-etl.sql.ts devolvem) ───────
export interface LinhaEstadia {
  id_locacao: string;
  raiz: string;
  cadeia: string[];
  chegada: string;
  ini: string;
  fim: string;
  perm: string;
  ocup: string;
  descv: string;
  gorjeta: string;
  tipo_desc: string | null;
  ocupantes: number | null;
  categoria_id: number;
  categoria: string;
  suite: string;
  funcionario: number | null;
  meios: string[] | null;
  meios_dep: string[] | null;
}
export interface LinhaPessoa {
  loc: string;
  id_cliente: string;
  ordem: number | string | null;
  id_pessoa: string | null;
  doc: string | null;
  celular: string | null;
  telefone1: string | null;
  telefone2: string | null;
  email: string | null;
  sexo: string | null;
  /** Só para o gênero pelo 1º nome (A1); nunca sai desta função. */
  primeiro_nome?: string | null;
  ano_nascimento: number | null;
  /** Aniversário (F4); ausente nas linhas da carga sob demanda. */
  mes_nascimento?: number | null;
  dia_nascimento?: number | null;
  cadastro_em: string | null;
}
export interface LinhaItem {
  loc: string;
  id_item: string;
  id_item_pai: string | null;
  id_pacote: string | null;
  produto_id: string;
  produto: string | null;
  tipo: string | null;
  quantidade: string;
  preco: string;
  lancado: string | null;
}
/** Pacote ligado a uma reserva (crm-etl.sql.ts, SQL_PACOTES_RESERVA). */
export interface LinhaPacoteReserva {
  id_pacote_uso: string;
  id_reserva: string;
  pacote_id: string | null;
  pacote: string | null;
  usado: string | null;
  excluido: string | null;
  valor_catalogo: string | null;
}
export interface LinhaReserva {
  id_reserva: string;
  loc: string | null;
  id_cliente: string | null;
  canal: string | null;
  criada: string | null;
  inicio: string | null;
  cancelada: string | null;
  no_show: boolean;
  periodo: string | null;
  valor: string | null;
  qtd_hospedes: number | null;
  doc: string | null;
  programada_guia: boolean;
  valor_pago_site: string | null;
  desconto_reserva?: string | null;
  valor_deposito?: string | null;
  categoria_reservada_id?: number | null;
  categoria_reservada?: string | null;
  /** Código BRUTO da observação (CUPOM_SQL): nunca gravado sem passar por cupomCodigo. */
  cupom_codigo?: string | null;
}

// ── Linhas do raw ──────────────────────────────────────────────────────────
export interface Hash {
  doc_hash: string | null;
  doc_tipo: TipoDocumento | null;
  doc_key_id: string | null;
}
export interface RawEstadia {
  unidade: string;
  id_estadia: string;
  id_locacao_final: string;
  locacoes: string[];
  troca_de_suite: boolean;
  moeda: string;
  chegada_em: string;
  checkin_em: string;
  checkout_em: string;
  dia_comercial: string;
  duracao_min: number;
  tipo_periodo: string;
  categoria_id: number;
  categoria: string;
  suite: string;
  ocupantes: number | null;
  valor_permanencia: string;
  valor_ocupante_adicional: string;
  valor_consumo: string;
  valor_bruto: string;
  valor_desconto: string;
  valor_total: string;
  gorjeta: string;
  tipo_desconto: string | null;
  meios_pagamento: string[];
  meios_deposito: string[];
  tabela_preco: string | null;
  id_reserva: string | null;
  canal: string | null;
  id_funcionario: number | null;
  qtd_pessoas: number;
  flag_teste: boolean;
}
export interface RawPessoaEstadia extends Hash {
  unidade: string;
  id_estadia: string;
  id_cliente: string;
  id_pessoa: string | null;
  ordem: number;
  papel: 'titular' | 'acompanhante';
  tem_telefone: boolean;
  tem_email: boolean;
}
export interface RawCliente extends Hash {
  unidade: string;
  id_cliente: string;
  id_pessoa: string | null;
  tem_telefone: boolean;
  tem_email: boolean;
  /** Bruto do Automo (MASCULINO, FEMININO, OUTRO…). */
  sexo: string | null;
  /** A1: corrigido pelo 1º nome (ver crm-etl.genero.ts). */
  genero: Genero | null;
  genero_fonte: FonteGenero | null;
  ano_nascimento: number | null;
  /** Aniversário (F4): dia e mês, os dois ou nenhum. */
  mes_nascimento: number | null;
  dia_nascimento: number | null;
  cadastro_em: string | null;
}
export interface RawItem {
  unidade: string;
  id_item: string;
  id_estadia: string;
  id_locacao: string;
  produto_id: string;
  produto: string | null;
  tipo_produto: string | null;
  grupo: string;
  eh_pacote: boolean;
  id_item_pai: string | null;
  id_pacote: string | null;
  quantidade: string;
  valor_unitario: string;
  valor_total: string;
  /** A3: o CRM tira do consumo real (Top itens); continua no valor da estadia. */
  motivo_exclusao: MotivoExclusao | null;
  lancado_em: string | null;
}
export interface RawPacote {
  unidade: string;
  id_item: string;
  id_estadia: string;
  produto: string | null;
  quantidade: string;
  valor_total: string;
}
export interface RawReservaPacote {
  unidade: string;
  id_pacote_uso: string;
  id_reserva: string;
  pacote_id: string | null;
  pacote: string | null;
  usado_em: string | null;
  excluido_em: string | null;
  /** Preço ATUAL do catálogo, só referência: o vendido está em itens_consumo (id_pacote). */
  valor_catalogo: string | null;
}
export interface RawReserva extends Hash {
  unidade: string;
  id_reserva: string;
  id_estadia: string | null;
  id_locacao: string | null;
  id_cliente: string | null;
  canal: string | null;
  criada_em: string | null;
  inicio_em: string | null;
  cancelada_em: string | null;
  no_show: boolean;
  periodo: string | null;
  valor: string | null;
  qtd_hospedes: number | null;
  antecedencia_dias: number | null;
  /** Guia agendado (reserva_programada_guia); false fora do Guia. */
  programada_guia: boolean;
  /** Site (origem 4): valor PAGO, como no dashboard de Reservas; nulo nos outros canais. */
  valor_pago_site: string | null;
  /** Desconto da reserva em R$. */
  desconto_reserva: string | null;
  /** R$ cobrado na venda (com desconto e pacote); % do cupom = desconto / (valor_deposito + desconto). */
  valor_deposito: string | null;
  /** Categoria reservada: a da reserva ou, sem ela, a ATUAL da suíte reservada. */
  categoria_reservada_id: number | null;
  categoria_reservada: string | null;
  /** Código de campanha ou OUTRO_CUPOM; ausente quando a lista de campanhas não foi lida. */
  cupom_codigo?: string | null;
}
/** Conferência por dia comercial: o CRM recalcula das próprias tabelas e compara. */
export interface ChecksumDia {
  estadias: number;
  total_centavos: number;
  itens: number;
  pessoas: number;
}
export interface LoteRaw {
  estadias: RawEstadia[];
  pessoas: RawPessoaEstadia[];
  clientes: RawCliente[];
  itens: RawItem[];
  pacotes: RawPacote[];
  reservas: RawReserva[];
  reservasPacotes: RawReservaPacote[];
  /** Reservas cujos pacotes foram LIDOS neste bloco (o destino substitui só elas). */
  idsReservasComPacotes: string[];
  /** LGPD: ids de cliente excluídos que apareceram no lote (só ids internos, para contar e não enfileirar). */
  idsExcluidos: string[];
  checksums: Record<string, ChecksumDia>;
}

// ── Utilidades ─────────────────────────────────────────────────────────────
const centavos = (v: string | number | null | undefined) => Math.round(Number(v ?? 0) * 100);
const reais = (c: number) => (c / 100).toFixed(2);

/** Texto local do Automo (sem fuso) → ISO 8601 com o deslocamento do fuso da unidade. */
export function isoLocal(local: string | null, fuso: string): string | null {
  return local ? moment.tz(local, 'YYYY-MM-DDTHH:mm:ss.SSS', fuso).format('YYYY-MM-DDTHH:mm:ssZ') : null;
}

/** Dia comercial do check-out: check-out às 05:59 conta no dia anterior. */
export function diaComercial(fimLocal: string): string {
  return moment.utc(fimLocal, 'YYYY-MM-DDTHH:mm:ss.SSS').subtract(HORA_DIA_COMERCIAL, 'hours').format('YYYY-MM-DD');
}

const telefoneValido = (...v: (string | null)[]) => v.some((t) => (t ?? '').replace(/\D/g, '').length >= 10);
const emailValido = (e: string | null) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((e ?? '').trim());

/**
 * Tipo de período, a MESMA regra do Analytics (determineRentalPeriod): pela
 * duração da estadia inteira (chegada → check-out) e, nas unidades com
 * Day Use/Pernoite/Diária, pela hora de chegada e de saída quando há reserva.
 */
export function tipoPeriodo(tenant: TenantConfig, chegada: string, fim: string, temReserva: boolean): string {
  const ini = moment.utc(chegada, 'YYYY-MM-DDTHH:mm:ss.SSS');
  const out = moment.utc(fim, 'YYYY-MM-DDTHH:mm:ss.SSS');
  const seg = out.diff(ini, 'seconds');
  for (const t of tenant.rentalTypes) if (seg <= t.maxSeconds) return t.type;
  const ultimo = tenant.rentalTypes[tenant.rentalTypes.length - 1].type;
  if (!tenant.extendedRentalRules || !temReserva) return ultimo;
  const hi = ini.hours();
  const ho = out.hours();
  const mo = out.minutes();
  if (hi >= 13 && ho <= 19 && mo <= 15) return 'DAY_USE';
  if (hi >= 20 && hi <= 23 && ho >= 8 && (ho < 12 || (ho === 12 && mo <= 15)) && seg >= 12 * 3600 + 15 * 60)
    return 'OVERNIGHT';
  if (seg > 16 * 3600 + 15 * 60 || (hi <= 15 && (ho > 12 || (ho === 12 && mo <= 15)))) return 'DAILY';
  return ultimo;
}

/**
 * Registro de teste (flag_teste). A regra ainda será fechada com o CRM; até
 * lá nenhuma estadia é marcada.
 */
export function ehEstadiaDeTeste(_e: Omit<RawEstadia, 'flag_teste'>): boolean {
  return false;
}

export interface EntradaTransformar {
  tenant: TenantConfig;
  chave: { id: string; segredo: string };
  estadias: LinhaEstadia[];
  pessoas: LinhaPessoa[];
  itens: LinhaItem[];
  reservas: LinhaReserva[];
  tabelas: Map<string, string>;
  /** Dicionário 1º nome → gênero da unidade (A1); sem ele, só o sexo do Automo. */
  generos?: ReadonlyMap<string, Genero>;
  /** Pacotes das reservas do lote; ausente = não lidos (sem permissão): nada é substituído. */
  pacotesReserva?: LinhaPacoteReserva[];
  /**
   * LGPD: quem pediu exclusão não tem raw.clientes e os atributos pessoais de
   * pessoas/reservas saem anonimizados (a linha continua, para as contagens).
   */
  excluidos?: ExcluidosLgpd;
  /** Códigos das campanhas (listaCupons); ausente/vazio = indisponível: cupom_codigo não é enviado. */
  cupons?: ReadonlySet<string> | null;
}

/** Marcador de cupom cujo código não é de campanha (ou é ilegível). */
export const OUTRO_CUPOM = 'OUTRO_CUPOM';
const normalizarCupom = (v: string | null | undefined) => (v ?? '').trim().toUpperCase();

/** A lista de campanhas do CRM normalizada; OUTRO_CUPOM não vale como campanha. */
export function listaCupons(codigos: (string | null)[]): Set<string> {
  return new Set(codigos.map(normalizarCupom).filter((c) => c && c !== OUTRO_CUPOM));
}

/**
 * O que vai para o CRM: o código só se for de campanha; qualquer outro (pode ter
 * nome de pessoa) vira OUTRO_CUPOM. Sem marcador, null.
 */
export function cupomCodigo(bruto: string | null | undefined, cupons: ReadonlySet<string>): string | null {
  const c = normalizarCupom(bruto);
  if (!c) return null;
  return cupons.has(c) ? c : OUTRO_CUPOM;
}

const HASH_NULO: Hash = { doc_hash: null, doc_tipo: null, doc_key_id: null };

/** doc_hash (HMAC) do documento, com a chave ATUAL; sem documento válido, tudo nulo. */
export function hashDoc(un: UnidadeCrm, chave: { id: string; segredo: string }, doc: string | null): Hash {
  const n = normalizarDocumento(doc, un.pais);
  return n
    ? { doc_hash: docHash(chave.segredo, n), doc_tipo: n.tipo, doc_key_id: chave.id }
    : { doc_hash: null, doc_tipo: null, doc_key_id: null };
}

/**
 * A linha de raw.clientes de um cliente (a MESMA do ETL da noite e da carga
 * sob demanda): só depende da pessoa, não da estadia.
 */
export function clienteRaw(
  un: UnidadeCrm,
  chave: { id: string; segredo: string },
  p: Omit<LinhaPessoa, 'loc' | 'ordem'>,
  generos?: ReadonlyMap<string, Genero>,
): RawCliente {
  return {
    unidade: un.slug,
    id_cliente: p.id_cliente,
    id_pessoa: p.id_pessoa,
    ...hashDoc(un, chave, p.doc),
    tem_telefone: telefoneValido(p.celular, p.telefone1, p.telefone2),
    tem_email: emailValido(p.email),
    sexo: (p.sexo ?? '').trim().toUpperCase() || null,
    ...generoDe(p.sexo, p.primeiro_nome, generos),
    ano_nascimento: p.ano_nascimento,
    ...diaMes(p.mes_nascimento, p.dia_nascimento),
    cadastro_em: p.cadastro_em,
  };
}

/** Dia e mês do aniversário: os dois válidos (data possível), ou os dois null (nunca só um). */
export function diaMes(
  mes: number | string | null | undefined,
  dia: number | string | null | undefined,
): { mes_nascimento: number | null; dia_nascimento: number | null } {
  const m = Number(mes);
  const d = Number(dia);
  // Data possível num ano bissexto (29/02 vale; 31/04 e 30/02 não), como a CHECK do CRM.
  const ok =
    mes != null && dia != null && Number.isInteger(m) && Number.isInteger(d) && m >= 1 && m <= 12 && d >= 1 &&
    d <= new Date(Date.UTC(2000, m, 0)).getUTCDate();
  return ok ? { mes_nascimento: m, dia_nascimento: d } : { mes_nascimento: null, dia_nascimento: null };
}

/** Colaborador lido do Automo (SQL_COLABORADORES; só em memória). */
export interface LinhaColaborador {
  id_colaborador: string;
  doc: string | null;
  celular: string | null;
  telefone1: string | null;
  telefone2: string | null;
  email: string | null;
  ativo: boolean;
  desligado_em: string | null;
}

export interface RawColaborador {
  unidade: string;
  id_colaborador: string;
  doc_hash: string | null;
  doc_key_id: string | null;
  tel_hash: string | null;
  email_hash: string | null;
  hash_key_id: string | null;
  ativo: boolean;
  desligado_em: string | null;
}

/**
 * Linha de raw.colaboradores: o MESMO doc_hash de raw.clientes e os MESMOS
 * tel_hash/email_hash de raw.clientes_pii (chave do doc_hash), para o CRM
 * casar. Nada em claro.
 */
export function colaboradorRaw(un: UnidadeCrm, chave: { id: string; segredo: string }, l: LinhaColaborador): RawColaborador {
  const h = hashDoc(un, chave, l.doc);
  const tel = escolherTelefones([l.celular, l.telefone1, l.telefone2], un.pais).escolhido;
  const email = normalizarEmail(l.email);
  const telHash = tel ? hmacHex(chave.segredo, mensagemTel(tel)) : null;
  const emailHash = email ? hmacHex(chave.segredo, mensagemEmail(email)) : null;
  return {
    unidade: un.slug,
    id_colaborador: l.id_colaborador,
    doc_hash: h.doc_hash,
    doc_key_id: h.doc_key_id,
    tel_hash: telHash,
    email_hash: emailHash,
    hash_key_id: telHash || emailHash ? chave.id : null,
    ativo: !!l.ativo,
    desligado_em: l.ativo ? null : (l.desligado_em ?? null),
  };
}

export function transformar(e: EntradaTransformar): LoteRaw {
  const un = unidadeCrm(e.tenant.slug);
  const hash = (doc: string | null): Hash => hashDoc(un, e.chave, doc);
  const idsExcluidos = new Set<string>();
  /** hash + marca de excluído (id_cliente OU doc_hash calculado agora, com a chave atual). */
  const hashLgpd = (idCliente: string | null, doc: string | null): { h: Hash; excluido: boolean } => {
    const h = hash(doc);
    if (!e.excluidos || !estaExcluido(idCliente, h.doc_hash, e.excluidos)) return { h, excluido: false };
    if (idCliente != null) idsExcluidos.add(String(idCliente));
    return { h: HASH_NULO, excluido: true };
  };

  // Locação (qualquer perna da cadeia) → raiz da estadia.
  const raizDe = new Map<string, string>();
  for (const s of e.estadias) for (const l of s.cadeia) raizDe.set(l, s.raiz);

  // Itens: só os das estadias do lote; somados por estadia.
  const itens: RawItem[] = [];
  const pacotes: RawPacote[] = [];
  const consumo = new Map<string, number>();
  for (const i of e.itens) {
    const raiz = raizDe.get(i.loc);
    if (!raiz) continue;
    const preco = centavos(i.preco);
    const total = Math.round(Number(i.quantidade) * preco);
    consumo.set(raiz, (consumo.get(raiz) ?? 0) + total);
    const pacote = ehPacote(un.slug, i.tipo);
    itens.push({
      unidade: un.slug,
      id_item: i.id_item,
      id_estadia: raiz,
      id_locacao: i.loc,
      produto_id: i.produto_id,
      produto: i.produto,
      tipo_produto: i.tipo,
      grupo: grupoDoItem(un.slug, i.tipo, i.produto),
      eh_pacote: pacote,
      id_item_pai: i.id_item_pai,
      id_pacote: i.id_pacote,
      quantidade: String(Number(i.quantidade)),
      valor_unitario: reais(preco),
      valor_total: reais(total),
      motivo_exclusao: motivoExclusao(i.tipo, i.produto, preco),
      lancado_em: isoLocal(i.lancado, un.fuso),
    });
    if (pacote)
      pacotes.push({
        unidade: un.slug,
        id_item: i.id_item,
        id_estadia: raiz,
        produto: i.produto,
        quantidade: String(Number(i.quantidade)),
        valor_total: reais(total),
      });
  }

  // Pessoas: um registro por cliente em cada estadia (o mesmo cliente pode
  // estar em mais de uma perna da cadeia): da 1ª perna (chegada) para a última
  // e, dentro da perna, na ordem do Automo. O 1º é o titular.
  const pessoas: RawPessoaEstadia[] = [];
  const clientes = new Map<string, RawCliente>();
  const ordemCadeia = new Map<string, number>();
  for (const s of e.estadias) s.cadeia.forEach((l, i) => ordemCadeia.set(l, i));
  const porEstadia = new Map<string, LinhaPessoa[]>();
  for (const p of e.pessoas) {
    const raiz = raizDe.get(p.loc);
    if (!raiz) continue;
    const l = porEstadia.get(raiz) ?? [];
    l.push(p);
    porEstadia.set(raiz, l);
  }
  for (const [raiz, lista] of porEstadia) {
    lista.sort(
      (a, b) =>
        (ordemCadeia.get(a.loc) ?? 0) - (ordemCadeia.get(b.loc) ?? 0) ||
        Number(a.ordem ?? Infinity) - Number(b.ordem ?? Infinity) ||
        Number(a.id_cliente) - Number(b.id_cliente),
    );
    const vistos = new Set<string>();
    for (const p of lista) {
      if (vistos.has(p.id_cliente)) continue;
      vistos.add(p.id_cliente);
      const { h, excluido } = hashLgpd(p.id_cliente, p.doc);
      // Excluído (LGPD): a linha fica (conta qtd_pessoas e define o titular), sem atributo pessoal.
      pessoas.push({
        unidade: un.slug,
        id_estadia: raiz,
        id_cliente: p.id_cliente,
        id_pessoa: excluido ? null : p.id_pessoa,
        ordem: vistos.size,
        papel: vistos.size === 1 ? 'titular' : 'acompanhante',
        ...h,
        tem_telefone: excluido ? false : telefoneValido(p.celular, p.telefone1, p.telefone2),
        tem_email: excluido ? false : emailValido(p.email),
      });
      if (!excluido) clientes.set(p.id_cliente, clienteRaw(un, e.chave, p, e.generos));
    }
  }

  // Reservas: a da estadia é a primeira (menor id) não cancelada ligada à cadeia.
  const reservas: RawReserva[] = [];
  const reservaDa = new Map<string, LinhaReserva>();
  for (const r of e.reservas) {
    const raiz = r.loc ? (raizDe.get(r.loc) ?? null) : null;
    if (raiz && !r.cancelada && !reservaDa.has(raiz)) reservaDa.set(raiz, r);
    const criada = r.criada ? moment.utc(r.criada, 'YYYY-MM-DDTHH:mm:ss.SSS') : null;
    const inicio = r.inicio ? moment.utc(r.inicio, 'YYYY-MM-DDTHH:mm:ss.SSS') : null;
    const hashReserva = hashLgpd(r.id_cliente, r.doc).h;
    reservas.push({
      unidade: un.slug,
      id_reserva: r.id_reserva,
      id_estadia: raiz,
      id_locacao: r.loc,
      id_cliente: r.id_cliente,
      canal: r.canal,
      criada_em: isoLocal(r.criada, un.fuso),
      inicio_em: isoLocal(r.inicio, un.fuso),
      cancelada_em: isoLocal(r.cancelada, un.fuso),
      no_show: !!r.no_show,
      periodo: r.periodo,
      valor: r.valor,
      qtd_hospedes: r.qtd_hospedes,
      antecedencia_dias:
        criada && inicio ? inicio.clone().startOf('day').diff(criada.clone().startOf('day'), 'days') : null,
      programada_guia: !!r.programada_guia,
      valor_pago_site: r.valor_pago_site ?? null,
      desconto_reserva: r.desconto_reserva ?? null,
      valor_deposito: r.valor_deposito ?? null,
      categoria_reservada_id: r.categoria_reservada_id ?? null,
      categoria_reservada: r.categoria_reservada ?? null,
      ...(e.cupons?.size ? { cupom_codigo: cupomCodigo(r.cupom_codigo, e.cupons) } : {}),
      ...hashReserva,
    });
  }

  const qtdPessoas = new Map<string, number>();
  for (const p of pessoas) qtdPessoas.set(p.id_estadia, (qtdPessoas.get(p.id_estadia) ?? 0) + 1);

  const estadias: RawEstadia[] = [];
  const checksums: Record<string, ChecksumDia> = {};
  for (const s of e.estadias) {
    const perm = centavos(s.perm);
    const ocup = centavos(s.ocup);
    const cons = consumo.get(s.raiz) ?? 0;
    const desc = centavos(s.descv);
    const bruto = perm + ocup + cons;
    const total = bruto - desc;
    const reserva = reservaDa.get(s.raiz) ?? null;
    const dia = diaComercial(s.fim);
    const base: Omit<RawEstadia, 'flag_teste'> = {
      unidade: un.slug,
      id_estadia: s.raiz,
      id_locacao_final: s.id_locacao,
      locacoes: s.cadeia,
      troca_de_suite: s.cadeia.length > 1,
      moeda: un.moeda,
      chegada_em: isoLocal(s.chegada, un.fuso)!,
      checkin_em: isoLocal(s.ini, un.fuso)!,
      checkout_em: isoLocal(s.fim, un.fuso)!,
      dia_comercial: dia,
      duracao_min: Math.round(
        moment.utc(s.fim, 'YYYY-MM-DDTHH:mm:ss.SSS').diff(moment.utc(s.chegada, 'YYYY-MM-DDTHH:mm:ss.SSS'), 'seconds') / 60,
      ),
      tipo_periodo: tipoPeriodo(e.tenant, s.chegada, s.fim, reserva !== null),
      categoria_id: s.categoria_id,
      categoria: s.categoria,
      suite: s.suite,
      ocupantes: s.ocupantes,
      valor_permanencia: reais(perm),
      valor_ocupante_adicional: reais(ocup),
      valor_consumo: reais(cons),
      valor_bruto: reais(bruto),
      valor_desconto: reais(desc),
      valor_total: reais(total),
      gorjeta: reais(centavos(s.gorjeta)),
      tipo_desconto: desc > 0 ? s.tipo_desc : null,
      meios_pagamento: [...(s.meios ?? [])].sort(),
      meios_deposito: [...(s.meios_dep ?? [])].sort(),
      tabela_preco: e.tabelas.get(s.raiz) ?? e.tabelas.get(s.id_locacao) ?? null,
      id_reserva: reserva?.id_reserva ?? null,
      canal: reserva?.canal ?? null,
      id_funcionario: s.funcionario,
      qtd_pessoas: qtdPessoas.get(s.raiz) ?? 0,
    };
    estadias.push({ ...base, flag_teste: ehEstadiaDeTeste(base) });
    const c = (checksums[dia] ??= { estadias: 0, total_centavos: 0, itens: 0, pessoas: 0 });
    c.estadias++;
    c.total_centavos += total;
    c.pessoas += qtdPessoas.get(s.raiz) ?? 0;
  }
  const diaDa = new Map(estadias.map((s) => [s.id_estadia, s.dia_comercial]));
  for (const i of itens) checksums[diaDa.get(i.id_estadia)!].itens++;

  // Pacotes das reservas: só quando foram lidos (sem leitura, nada é substituído).
  const reservasPacotes: RawReservaPacote[] = (e.pacotesReserva ?? []).map((p) => ({
    unidade: un.slug,
    id_pacote_uso: p.id_pacote_uso,
    id_reserva: p.id_reserva,
    pacote_id: p.pacote_id,
    pacote: p.pacote,
    usado_em: isoLocal(p.usado, un.fuso),
    excluido_em: isoLocal(p.excluido, un.fuso),
    valor_catalogo: p.valor_catalogo,
  }));
  const idsReservasComPacotes = e.pacotesReserva ? reservas.map((r) => r.id_reserva) : [];

  return {
    estadias,
    pessoas,
    clientes: [...clientes.values()],
    itens,
    pacotes,
    reservas,
    reservasPacotes,
    idsReservasComPacotes,
    idsExcluidos: [...idsExcluidos],
    checksums,
  };
}
