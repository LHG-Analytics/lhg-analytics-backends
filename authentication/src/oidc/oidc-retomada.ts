import * as crypto from 'crypto';

/**
 * RETOMADA do login quando a tela ficou aberta além do prazo da interação
 * (60 min): o "Entrar" chegava a uma interação que não existe mais e a tentativa
 * era descartada (a tela só "recarregava"). Agora, com as credenciais CONFERIDAS
 * (mesmas regras de bloqueio e auditoria), o login central grava um PASSE curto,
 * de uso único, preso a este navegador (cookie httpOnly no caminho do issuer) e
 * ao sistema de origem; recomeça o login pelo sistema e, na nova interação, o
 * passe conclui o login sem pedir a senha de novo. Sem passe válido, a tela nova
 * mostra o aviso (nunca falha em silêncio). Sem laço: o passe é consumido no 1º uso.
 */
export const RETOMADA_COOKIE = 'hub_retomada';
export const RETOMADA_TTL_S = 120;
/** Aviso para a próxima tela de login (só códigos conhecidos; o texto é da tela). */
export const AVISO_COOKIE = 'hub_login_aviso';
export const AVISOS = ['expirado', 'credenciais', 'inativo'] as const;
export type Aviso = (typeof AVISOS)[number];
export const avisoValido = (v: unknown): v is Aviso =>
  typeof v === 'string' && (AVISOS as readonly string[]).includes(v);

export interface Retomada {
  /** sub (publicId) da pessoa. */
  s: string;
  /** Método do login conferido. */
  a: 'pwd' | 'google';
  /** "Manter conectado". */
  l: boolean;
  /** client_id do sistema de origem: o passe só vale para ele. */
  c: string;
  /** Vence em (ms). */
  e: number;
  /** Identificador único (uso único). */
  j: string;
}

const chave = (segredo: string) =>
  crypto.createHash('sha256').update(`hub-retomada:${segredo}`).digest();

export function assinarRetomada(
  r: Pick<Retomada, 's' | 'a' | 'l' | 'c'>,
  segredo: string,
  agora = Date.now(),
): string {
  const corpo = Buffer.from(
    JSON.stringify({
      ...r,
      e: agora + RETOMADA_TTL_S * 1000,
      j: crypto.randomUUID(),
    }),
  ).toString('base64url');
  const mac = crypto
    .createHmac('sha256', chave(segredo))
    .update(corpo)
    .digest('base64url');
  return `${corpo}.${mac}`;
}

/** Confere assinatura e validade; null se não servir. */
export function lerRetomada(
  raw: unknown,
  segredo: string,
  agora = Date.now(),
): Retomada | null {
  if (typeof raw !== 'string' || !raw.includes('.')) return null;
  const [corpo, mac] = raw.split('.');
  const esperado = crypto
    .createHmac('sha256', chave(segredo))
    .update(corpo)
    .digest();
  const recebido = Buffer.from(mac ?? '', 'base64url');
  if (
    recebido.length !== esperado.length ||
    !crypto.timingSafeEqual(recebido, esperado)
  )
    return null;
  try {
    const r = JSON.parse(Buffer.from(corpo, 'base64url').toString('utf8'));
    const ok =
      typeof r?.s === 'string' &&
      (r.a === 'pwd' || r.a === 'google') &&
      typeof r.l === 'boolean' &&
      typeof r.c === 'string' &&
      typeof r.e === 'number' &&
      typeof r.j === 'string' &&
      r.e > agora;
    return ok ? (r as Retomada) : null;
  } catch {
    return null;
  }
}

/**
 * Anti login-CSRF: a retomada só confere a senha de um envio feito PELA tela de
 * login (mesma origem). Um POST de outro site chega sem o cookie da interação
 * (SameSite=Lax) e cairia na retomada com as credenciais de quem montou a
 * página. Aceita: Sec-Fetch-Site=same-origin; ou, sem ele, Origin (ou a origem
 * do Referer) numa das origens da tela de login. Sem nenhum dos dois: recusa.
 */
export function envioDaTelaDeLogin(
  h: Record<string, string | string[] | undefined>,
  origensPermitidas: readonly string[],
): boolean {
  const um = (v: string | string[] | undefined) =>
    Array.isArray(v) ? v[0] : v;
  const sfs = um(h['sec-fetch-site'])?.toLowerCase();
  if (sfs === 'same-origin') return true;
  if (sfs && sfs !== 'same-site') return false; // cross-site, none
  let origem = um(h.origin);
  if (!origem || origem === 'null') {
    try {
      origem = new URL(um(h.referer) ?? '').origin;
    } catch {
      return false;
    }
  }
  return origensPermitidas.includes(origem);
}

/** Passes já usados (o authentication roda em 1 processo; o passe vive 2 min). */
export class PassesUsados {
  private readonly m = new Map<string, number>();
  /** true na 1ª vez (e marca); false se já foi usado. */
  usar(j: string, ate: number, agora = Date.now()): boolean {
    for (const [k, v] of this.m) if (v <= agora) this.m.delete(k);
    if (this.m.has(j)) return false;
    this.m.set(j, ate);
    return true;
  }
}
