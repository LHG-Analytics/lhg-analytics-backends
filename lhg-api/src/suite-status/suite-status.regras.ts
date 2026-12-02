/**
 * Regras puras do coletor do mosaico: transformam UMA leitura da réplica no
 * que precisa ser gravado no Supabase do CRM, comparando com o que já foi
 * gravado (estado em memória). Sem I/O; os testes exercitam tudo aqui.
 *
 * - suite_status: só grava a suíte cujo estado mudou (visto_em = hora da
 *   mudança, não da leitura); apaga a que saiu da lista.
 * - suite_evento: cada linha nova do histórico do Automo (id > marca) e o
 *   fechamento (fim) das que estavam abertas. Na 1ª vez (sem marca), os
 *   eventos começam pelos estados abertos.
 */
import * as moment from 'moment-timezone';
import { ESTADOS_DE_LOCACAO } from './suite-status.sql';

/** Uma linha do histórico como a consulta devolve (datas em texto local). */
export interface LinhaHistorico {
  id_apartamento: number;
  suite: string;
  categoria_id: number;
  categoria: string;
  id_historico: number;
  id_apartamentostate: number;
  estado: string;
  inicio: string;
  fim: string | null;
  id_estadia: number | null;
}

export interface LinhaEmCurso {
  id_locacao: number;
  id_estadia: number | null;
  id_apartamento: number;
  id_cliente: number | null;
  inicio: string;
}

export interface LinhaFechada {
  id_locacao: number;
  tipo_fim: string;
  fim: string | null;
}

export interface Leitura {
  em_recuperacao: boolean | null;
  wal_em_dia: boolean | null;
  replay_em: string | null;
  atraso_s: number | null;
  abertos: LinhaHistorico[];
  eventos: LinhaHistorico[];
  em_curso: LinhaEmCurso[];
  fechadas: LinhaFechada[];
}

/** ops.estadia_em_curso: só ids internos (o CRM resolve a pessoa no servidor). */
export interface RegistroEmCurso {
  unidade: string;
  id_locacao: number;
  id_estadia: number | null;
  id_apartamento: number;
  id_cliente: number | null;
  inicio: string;
  fim: string | null;
  tipo_fim: string | null;
}

export interface RegistroStatus {
  unidade: string;
  id_apartamento: number;
  suite: string;
  categoria_id: number;
  categoria: string;
  estado: string;
  estado_desde: string;
  id_historico: number;
  id_apartamentostate: number;
  id_locacao: number | null;
  id_estadia: number | null;
  visto_em: string;
}

export interface RegistroEvento {
  unidade: string;
  id_historico: number;
  inicio: string;
  fim: string | null;
  id_apartamento: number;
  suite: string;
  categoria_id: number;
  estado: string;
  id_apartamentostate: number;
  id_locacao: number | null;
  id_estadia: number | null;
}

export interface RegistroColeta {
  unidade: string;
  ultima_leitura_em: string;
  ultima_ok_em: string | null;
  ok: boolean;
  erro: string | null;
  replay_em: string | null;
  wal_em_dia: boolean | null;
  atraso_s: number | null;
  suites: number | null;
}

/** O que o coletor sabe do que já está gravado, por unidade. */
export interface EstadoUnidade {
  status: Map<number, RegistroStatus>;
  /** Maior id_historico já gravado em suite_evento (null = nunca gravou). */
  marca: number | null;
  /** Ids abertos na última leitura: a próxima busca o fim deles. */
  pendentes: number[];
  /** Locações em curso já gravadas (fim nulo), por id_locacao. */
  emCurso: Map<number, RegistroEmCurso>;
}

export interface Plano {
  status: RegistroStatus[];
  remover: number[];
  eventos: RegistroEvento[];
  emCurso: RegistroEmCurso[];
  novoEstado: EstadoUnidade;
}

export const estadoVazio = (): EstadoUnidade => ({
  status: new Map(),
  marca: null,
  pendentes: [],
  emCurso: new Map(),
});

const FMT_LOCAL = 'YYYY-MM-DDTHH:mm:ss.SSS';

/** Texto local do Automo (sem fuso) → ISO 8601 com o deslocamento do fuso da unidade. */
export function isoDoFuso(local: string, fuso: string): string {
  return moment.tz(local, FMT_LOCAL, fuso).format('YYYY-MM-DDTHH:mm:ss.SSSZ');
}

const ehLocacao = (estado: string) =>
  (ESTADOS_DE_LOCACAO as readonly string[]).includes(estado);

function paraEvento(
  unidade: string,
  l: LinhaHistorico,
  fuso: string
): RegistroEvento {
  const loc = ehLocacao(l.estado);
  return {
    unidade,
    id_historico: l.id_historico,
    inicio: isoDoFuso(l.inicio, fuso),
    fim: l.fim ? isoDoFuso(l.fim, fuso) : null,
    id_apartamento: l.id_apartamento,
    suite: l.suite,
    categoria_id: l.categoria_id,
    estado: l.estado,
    id_apartamentostate: l.id_apartamentostate,
    id_locacao: loc ? l.id_apartamentostate : null,
    id_estadia: loc ? l.id_estadia : null,
  };
}

/** Os campos que, se mudarem, regravam a suíte (visto_em fica de fora). */
function mudou(a: RegistroStatus, b: RegistroStatus): boolean {
  return (
    a.id_historico !== b.id_historico ||
    a.estado !== b.estado ||
    !mesmoInstante(a.estado_desde, b.estado_desde) ||
    a.suite !== b.suite ||
    a.categoria_id !== b.categoria_id ||
    a.categoria !== b.categoria ||
    a.id_estadia !== b.id_estadia
  );
}

export function planejar(
  unidade: string,
  fuso: string,
  anterior: EstadoUnidade,
  leitura: Leitura,
  agoraIso: string
): Plano {
  // ── suite_status ──
  const status: RegistroStatus[] = [];
  const novoStatus = new Map<number, RegistroStatus>();
  for (const l of leitura.abertos) {
    const ev = paraEvento(unidade, l, fuso);
    const reg: RegistroStatus = {
      unidade,
      id_apartamento: l.id_apartamento,
      suite: l.suite,
      categoria_id: l.categoria_id,
      categoria: l.categoria,
      estado: l.estado,
      estado_desde: ev.inicio,
      id_historico: l.id_historico,
      id_apartamentostate: l.id_apartamentostate,
      id_locacao: ev.id_locacao,
      id_estadia: ev.id_estadia,
      visto_em: agoraIso,
    };
    const antes = anterior.status.get(l.id_apartamento);
    if (!antes || mudou(antes, reg)) {
      status.push(reg);
      novoStatus.set(l.id_apartamento, reg);
    } else {
      novoStatus.set(l.id_apartamento, antes);
    }
  }
  const remover = [...anterior.status.keys()].filter(id => !novoStatus.has(id));

  // ── suite_evento ──
  const eventos: RegistroEvento[] = [];
  let marca = anterior.marca;
  if (anterior.marca === null) {
    for (const l of leitura.abertos) eventos.push(paraEvento(unidade, l, fuso));
    marca = leitura.abertos.length
      ? Math.max(...leitura.abertos.map(l => l.id_historico))
      : null;
  } else {
    const pend = new Set(anterior.pendentes);
    for (const l of leitura.eventos) {
      const novo = l.id_historico > anterior.marca;
      // Pendente que segue aberto: nada a gravar (já está lá com fim nulo).
      if (novo || (pend.has(l.id_historico) && l.fim))
        eventos.push(paraEvento(unidade, l, fuso));
      if (novo && l.id_historico > (marca as number)) marca = l.id_historico;
    }
  }

  // ── estadia_em_curso ──
  // Grava ao abrir e quando muda o titular (ou a suíte/estadia); fecha quando
  // a locação termina. A que sumiu dos abertos mas ainda não tem fim no
  // Automo continua pendente (a próxima leitura pergunta de novo).
  const emCurso: RegistroEmCurso[] = [];
  const novoEmCurso = new Map<number, RegistroEmCurso>();
  for (const l of leitura.em_curso) {
    const reg: RegistroEmCurso = {
      unidade,
      id_locacao: l.id_locacao,
      id_estadia: l.id_estadia,
      id_apartamento: l.id_apartamento,
      id_cliente: l.id_cliente,
      inicio: isoDoFuso(l.inicio, fuso),
      fim: null,
      tipo_fim: null,
    };
    const antes = anterior.emCurso.get(l.id_locacao);
    if (
      !antes ||
      antes.id_cliente !== reg.id_cliente ||
      antes.id_apartamento !== reg.id_apartamento ||
      antes.id_estadia !== reg.id_estadia ||
      !mesmoInstante(antes.inicio, reg.inicio)
    ) {
      emCurso.push(reg);
      novoEmCurso.set(l.id_locacao, reg);
    } else {
      novoEmCurso.set(l.id_locacao, antes);
    }
  }
  const fechadas = new Map(leitura.fechadas.map(f => [f.id_locacao, f]));
  for (const [id, antes] of anterior.emCurso) {
    if (novoEmCurso.has(id)) continue;
    const f = fechadas.get(id);
    if (f) {
      emCurso.push({
        ...antes,
        fim: f.fim ? isoDoFuso(f.fim, fuso) : null,
        tipo_fim: f.tipo_fim,
      });
    } else {
      novoEmCurso.set(id, antes);
    }
  }

  return {
    status,
    remover,
    eventos,
    emCurso,
    novoEstado: {
      status: novoStatus,
      marca,
      pendentes: leitura.abertos.map(l => l.id_historico),
      emCurso: novoEmCurso,
    },
  };
}

/** As locações em curso que a próxima leitura precisa checar se fecharam (busca pela PK). */
export function pendentesLocacao(e: EstadoUnidade): number[] {
  return [...e.emCurso.keys()];
}

/** Só a classe do erro (sem mensagem: ela pode trazer host ou usuário do banco). */
export function classeDoErro(e: unknown): string {
  const err = e as { name?: string; code?: string } | null;
  if (err?.name === 'UnidadeIndisponivelError')
    return 'UnidadeIndisponivelError';
  if (err?.code === '57014') return 'timeout';
  if (err?.code && /^[0-9A-Z]{5}$/.test(err.code)) return `pg_${err.code}`;
  if (err?.code) return String(err.code).slice(0, 40);
  return (err?.name ?? 'erro').slice(0, 40);
}

/** Mesmo instante, qualquer que seja o deslocamento (o banco devolve em UTC). */
function mesmoInstante(a: string, b: string): boolean {
  return Date.parse(a) === Date.parse(b);
}
