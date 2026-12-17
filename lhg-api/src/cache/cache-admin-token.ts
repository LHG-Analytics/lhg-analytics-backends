/**
 * Token de administração das rotas que APAGAM cache (/api/cache/clear e
 * /api/cache/clear-consolidated). Elas eram públicas: qualquer pessoa na
 * internet podia esvaziar o cache e derrubar a produção (27/11/2026).
 *
 * - Cabeçalho X-Cache-Admin-Token, comparado em tempo constante (hash SHA-256
 *   dos dois lados, então o tamanho também não vaza).
 * - O segredo vem SÓ do ambiente (CACHE_ADMIN_TOKEN, no mínimo 32 caracteres).
 *   Sem ele, ou com valor curto, as rotas ficam DESLIGADAS (404).
 * - O repo é público: nenhum segredo no código, nos testes ou em log.
 *
 * O warmup e o status continuam públicos: o GitHub Actions chama o warmup sem
 * credencial, e ele só recalcula, não apaga nada.
 */
import * as crypto from 'crypto';

export const CACHE_ADMIN_HEADER = 'x-cache-admin-token';
export const CACHE_ADMIN_MIN = 32;

export type ResultadoTokenCache = 'ok' | 'sem_config' | 'recusado';

const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest();

export function conferirTokenCache(
  recebido: unknown,
  env: NodeJS.ProcessEnv = process.env,
): ResultadoTokenCache {
  const esperado = (env.CACHE_ADMIN_TOKEN ?? '').trim();
  if (esperado.length < CACHE_ADMIN_MIN) return 'sem_config';
  if (typeof recebido !== 'string' || !recebido) return 'recusado';
  return crypto.timingSafeEqual(sha(recebido), sha(esperado)) ? 'ok' : 'recusado';
}
