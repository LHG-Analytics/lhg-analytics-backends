/**
 * "Sessões revogadas a partir de X", por pessoa (o MESMO critério do
 * authentication, authentication/src/auth/sessoes-revogadas.ts). O guard
 * recusa o access_token emitido antes da revogação (logout no HUB): 401 → o
 * front volta para o HUB, em vez de seguir até o token expirar (~1 h).
 *
 * O mapa fica em MEMÓRIA e é atualizado a cada 15 s pelo poller
 * (SessoesRevogadasService), que lê o endpoint interno do authentication na
 * mesma instância. O guard continua sem tocar banco por request.
 *
 * iat é em SEGUNDOS: recusa só iat < segundo da revogação (um login no mesmo
 * segundo do Sair continua valendo).
 */
import * as crypto from 'crypto';

export const JANELA_REVOGACOES_MS = 7 * 24 * 3600 * 1000;
export const INTERVALO_REVOGACOES_MS = 15 * 1000;

const revogadas = new Map<number, number>();

export function registrarRevogacao(userId: number, emMs: number): void {
  const atual = revogadas.get(userId);
  if (atual === undefined || emMs > atual) revogadas.set(userId, emMs);
}

export function sessaoRevogada(userId: number | undefined, iat: number | undefined): boolean {
  if (userId === undefined || typeof iat !== 'number') return false;
  const em = revogadas.get(userId);
  return em !== undefined && iat < Math.floor(em / 1000);
}

/** Só para os testes. */
export function limparRevogacoes(): void {
  revogadas.clear();
}

/** Credencial do endpoint interno: derivada do JWT_SECRET (igual no authentication). */
export function chaveInterna(segredo: string): string {
  return crypto.createHmac('sha256', segredo).update('lhg:sessoes-revogadas:v1').digest('hex');
}
