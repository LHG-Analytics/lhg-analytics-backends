import { BadRequestException } from '@nestjs/common';

/**
 * Perfil do NPS gerido pelo HUB (aprovado pelo Danilo em 19/12/2026).
 *
 * Fica em SystemAccess.config do acesso 'nps' (e em Invitation.systemConfig
 * até o aceite) e chega ao NPS como a claim "nps" do id_token/userinfo, SÓ
 * do cliente 'nps'. Formato combinado com o NPS (v1):
 *   "nps": { "v": 1, "papel": "admin"|"gerente"|"recepcao", "unidade": "<slug>"|null }
 * - admin: unidade null (rede toda); gerente e recepção: exatamente 1 unidade;
 * - claim AUSENTE = sem perfil no HUB (o NPS mantém o perfil local); nunca
 *   "nps": null. Multiunidade virá como v: 2 com "unidades": [...].
 * Lista FIXA de unidades de PRODUÇÃO do NPS (as *-teste nunca são oferecidas).
 */
export const NPS = 'nps';
export const CLIENTE_NPS = 'nps';
export const NPS_PAPEIS = ['admin', 'gerente', 'recepcao'] as const;
export const NPS_UNIDADES = [
  'tout',
  'lush-ipiranga',
  'lush-lapa',
  'altana',
  'andar-de-cima',
] as const;

export type PapelNps = (typeof NPS_PAPEIS)[number];
export type PerfilNps = { papel: PapelNps; unidade: string | null };
export type ClaimNps = { v: 1; papel: PapelNps; unidade: string | null };

const erro = (code: string, message: string) =>
  new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    message,
    code,
  });

export const perfilNpsObrigatorio = () =>
  erro(
    'NPS_PROFILE_REQUIRED',
    'Escolha o perfil e a unidade da pessoa no NPS para liberar o NPS',
  );

/** Erro do perfil, ou null se válido. Uma regra só para a entrada e o salvo. */
function problema(v: unknown): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    return 'Perfil do NPS inválido';
  }
  const o = v as Record<string, unknown>;
  const extras = Object.keys(o).filter(
    (k) => !['papel', 'unidade'].includes(k),
  );
  if (extras.length) return `Campo(s) não aceito(s): ${extras.join(', ')}`;
  if (!(NPS_PAPEIS as readonly unknown[]).includes(o.papel)) {
    return 'Perfil do NPS inválido: use admin, gerente ou recepcao';
  }
  if (o.papel === 'admin') {
    return o.unidade === null || o.unidade === undefined
      ? null
      : 'O administrador do NPS vale para a rede toda: não escolha unidade';
  }
  if (!(NPS_UNIDADES as readonly unknown[]).includes(o.unidade)) {
    return 'Unidade do NPS inválida: escolha uma das unidades da lista';
  }
  return null;
}

/** Entrada da API (painel do HUB). Inválido → 400 INVALID_NPS_PROFILE. */
export function lerPerfilNps(v: unknown): PerfilNps {
  const p = problema(v);
  if (p) throw erro('INVALID_NPS_PROFILE', p);
  const o = v as { papel: PapelNps; unidade?: string | null };
  return { papel: o.papel, unidade: o.papel === 'admin' ? null : o.unidade! };
}

/** Perfil salvo no banco (JSON), ou null se ausente ou fora do formato. */
export function perfilNpsSalvo(v: unknown): PerfilNps | null {
  if (v === null || v === undefined || problema(v)) return null;
  const o = v as { papel: PapelNps; unidade?: string | null };
  return { papel: o.papel, unidade: o.papel === 'admin' ? null : o.unidade! };
}

/** A claim "nps" (v1) do perfil salvo; undefined = sem perfil (claim ausente). */
export function claimNps(config: unknown): ClaimNps | undefined {
  const p = perfilNpsSalvo(config);
  return p ? { v: 1, papel: p.papel, unidade: p.unidade } : undefined;
}

export const mesmoPerfilNps = (a: PerfilNps | null, b: PerfilNps | null) =>
  a?.papel === b?.papel && (a?.unidade ?? null) === (b?.unidade ?? null);

/**
 * Config do acesso a criar no aceite do convite: hoje só o NPS (perfil
 * válido); qualquer outro sistema, ou perfil fora do formato → nada.
 */
export function configDoConvite(
  systemConfig: unknown,
  systemKey: string,
): PerfilNps | undefined {
  return systemKey === NPS
    ? (perfilNpsDoConvite(systemConfig) ?? undefined)
    : undefined;
}

/** Perfil do NPS guardado no convite (systemConfig.nps), ou null. */
export function perfilNpsDoConvite(systemConfig: unknown): PerfilNps | null {
  if (!systemConfig || typeof systemConfig !== 'object') return null;
  return perfilNpsSalvo((systemConfig as Record<string, unknown>)[NPS]);
}
