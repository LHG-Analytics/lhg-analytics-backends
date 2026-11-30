/**
 * "Sessões revogadas a partir de X", por pessoa. O access_token é um JWT sem
 * estado (vale até expirar, ~1 h): quando o HUB avisa o logout (back-channel)
 * ou um refresh é reusado, todos os tokens da pessoa emitidos ANTES da
 * revogação passam a ser recusados (401 → o front volta para o HUB).
 *
 * O mapa fica em MEMÓRIA (id → segundo da revogação): o guard não consulta o
 * banco por request (o banco de usuários fica longe da instância). É
 * alimentado na hora da revogação e por uma consulta leve a cada 15 s.
 *
 * O iat do JWT é em SEGUNDOS: recusa só iat < segundo da revogação, para não
 * derrubar um login feito no mesmo segundo do Sair.
 */
import * as crypto from 'crypto';

/** Janela que basta guardar: mais que a vida máxima de um access_token. */
export const JANELA_REVOGACOES_MS = 7 * 24 * 3600 * 1000;
export const INTERVALO_REVOGACOES_MS = 15 * 1000;

const revogadas = new Map<number, number>();

/** Registra (ou avança) a revogação de uma pessoa; em ms. */
export function registrarRevogacao(userId: number, emMs: number): void {
  const atual = revogadas.get(userId);
  if (atual === undefined || emMs > atual) revogadas.set(userId, emMs);
}

/** O token (iat em segundos) foi emitido antes da revogação da pessoa? */
export function sessaoRevogada(
  userId: number | undefined,
  iat: number | undefined,
): boolean {
  if (userId === undefined || typeof iat !== 'number') return false;
  const em = revogadas.get(userId);
  return em !== undefined && iat < Math.floor(em / 1000);
}

/** Só para os testes. */
export function limparRevogacoes(): void {
  revogadas.clear();
}

/**
 * Credencial do endpoint interno (o lhg-api lê as revogações): derivada do
 * JWT_SECRET, que os dois processos já compartilham. Nunca o segredo em si.
 */
export function chaveInterna(segredo: string): string {
  return crypto
    .createHmac('sha256', segredo)
    .update('lhg:sessoes-revogadas:v1')
    .digest('hex');
}

export function chaveInternaConfere(
  recebida: unknown,
  segredo: string | undefined,
): boolean {
  if (!segredo || typeof recebida !== 'string') return false;
  const a = Buffer.from(recebida);
  const b = Buffer.from(chaveInterna(segredo));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
