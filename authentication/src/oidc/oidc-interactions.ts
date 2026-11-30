import { Logger, UnauthorizedException } from '@nestjs/common';
import { UserStatus } from '@prisma/client';
import { NextFunction, Request, Response, Router, urlencoded } from 'express';
import { AccessService, requestContext } from '../access/access.service';
import { AuthService } from '../auth/auth.service';
import { PASSWORD_MAX_BYTES } from '../common/password';
import {
  assinarRetomada,
  AVISO_COOKIE,
  Aviso,
  lerRetomada,
  envioDaTelaDeLogin,
  PassesUsados,
  RETOMADA_COOKIE,
  RETOMADA_TTL_S,
} from './oidc-retomada';
import { GoogleSettings } from '../google/google.config';
import { GoogleIdentityProvider } from '../google/google-identity.provider';
import {
  GoogleLoginService,
  GoogleRefusal,
} from '../google/google-login.service';
import {
  OAUTH_TTL_MS,
  pkceChallenge,
  randomToken,
  sameString,
  signState,
  verifyState,
} from '../google/oauth-state';
import {
  mensagemDeErro,
  paginaLogin,
  SCRIPT_ENTRAR,
  SCRIPT_VOLTAR,
  cspComScript,
  paginaInteracaoPerdida,
} from './oidc-pages';

/** Cookie do estado do Google DENTRO do login central (separado do da 1c). */
export const OIDC_GOOGLE_COOKIE = 'hub_g_oauth';

export interface InteracoesDeps {
  provider: any;
  auth: AuthService;
  access: AccessService;
  googleProvider: GoogleIdentityProvider;
  googleLogin: GoogleLoginService;
  /** Configuração do Google do login central, ou null (desligado). */
  google: GoogleSettings | null;
  jwtSecret: string;
  /** Caminho público do issuer (ex.: /auth/oidc). */
  caminho: string;
  /** Tela mínima de homologação ligada? */
  paginaMinima: boolean;
  /** Para onde mandar a pessoa para a tela de login (com o uid e o erro). */
  urlDaInteracao: (uid: string, erro?: string) => string;
  /**
   * Interação vencida ou já concluída: o launchUrl do sistema do uid (do
   * banco, nunca da URL), ou null quando o uid é desconhecido (b2).
   */
  destinoDaInteracaoPerdida?: (uid: string | null) => Promise<string | null>;
  /** Portal do HUB para o botão "Ir para o HUB LHG" (b2), ou null. */
  portalDoHub?: string | null;
  /** client_id da interação vencida (memória de 60 min), ou null. */
  clienteDaInteracaoPerdida?: (uid: string | null) => string | null;
  /** id e status da pessoa pelo sub (para concluir a retomada). */
  pessoa?: (
    publicId: string,
  ) => Promise<{ id: number; status: UserStatus } | null>;
  /** Passes de retomada já usados (compartilhado com a URL da interação). */
  passesUsados?: PassesUsados;
  /**
   * Marca o passe como usado NO BANCO (vale entre instâncias, ex.: na troca do
   * deploy); false se já foi usado. Sem ela, só a memória do processo.
   */
  consumirPasse?: (j: string, ate: number) => Promise<boolean>;
  /** Origens da tela de login (issuer e a tela do HUB): anti login-CSRF. */
  origensDaTelaDeLogin?: readonly string[];
}

/**
 * Rotas das interações do login central, montadas em /oidc ANTES do
 * provedor. O corpo do formulário é lido aqui (urlencoded, pequeno); as
 * rotas do provedor (token etc.) continuam recebendo o corpo cru.
 */
/**
 * "Manter conectado": só o valor exato "1" conta como marcado. Sem o campo
 * (padrão, ou tela antiga), a sessão é de navegador.
 */
export function marcouManterConectado(corpo: unknown): boolean {
  return (corpo as { lembrar?: unknown } | undefined)?.lembrar === '1';
}

export function interacoes(d: InteracoesDeps): Router {
  const logger = new Logger('OIDC');
  const r = Router();
  const corpo = urlencoded({ extended: false, limit: '8kb' });
  // Express 4: erro de rota async vai para o next (senão a promessa fica solta).
  const seguro =
    (fn: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response, next: NextFunction) =>
      fn(req, res).catch(next);

  r.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  /** A interação do cookie, e só se for a do uid da URL. */
  async function interacao(req: Request, res: Response, uid: string) {
    try {
      const i = await d.provider.interactionDetails(req, res);
      return i?.uid === uid && i.prompt?.name === 'login' ? i : null;
    } catch {
      return null;
    }
  }

  /** Põe o hash do script inline da página no script-src desta resposta. */
  const comScript = (res: Response, script: string) => {
    const csp = cspComScript(
      res.getHeader('Content-Security-Policy') as string | undefined,
      script,
    );
    if (csp) res.setHeader('Content-Security-Policy', csp);
  };

  /**
   * Interação vencida ou já concluída (ex.: o 2º envio do form): b1 = 303 para
   * o launchUrl do sistema dono do uid (recomeça pelo login do sistema; com a
   * sessão do HUB viva, entra sem senha); b2 = página com "Ir para o HUB LHG"
   * e "Voltar". Nunca redireciona em laço: a página não se reenvia sozinha.
   */
  const invalida = async (res: Response, uid: string | null) => {
    const destino = d.destinoDaInteracaoPerdida
      ? await d.destinoDaInteracaoPerdida(uid)
      : null;
    if (destino) return res.redirect(303, destino);
    comScript(res, SCRIPT_VOLTAR);
    return res
      .status(400)
      .type('html')
      .send(paginaInteracaoPerdida(d.portalDoHub ?? null));
  };

  const voltar = (res: Response, uid: string, erro?: string) =>
    res.redirect(303, d.urlDaInteracao(uid, erro));

  // Retomada do login com a tela aberta além do prazo (oidc-retomada.ts).
  const usados = d.passesUsados ?? new PassesUsados();
  const cookieCurto = {
    httpOnly: true,
    secure: true,
    sameSite: 'lax' as const,
    path: d.caminho,
    maxAge: RETOMADA_TTL_S * 1000,
  };

  /**
   * "Entrar" numa interação vencida: confere as credenciais (mesmas regras) e,
   * se valerem, grava o passe e recomeça o login pelo sistema de origem, que
   * conclui sozinho. Senão, recomeça com o aviso na tela. Nunca em silêncio.
   */
  async function retomarLogin(req: Request, res: Response, uid: string) {
    const clientId = d.clienteDaInteracaoPerdida?.(uid) ?? null;
    const destino = d.destinoDaInteracaoPerdida
      ? await d.destinoDaInteracaoPerdida(uid)
      : null;
    if (!clientId || !destino) return invalida(res, uid);
    const comAviso = (a: Aviso) => {
      res.cookie(AVISO_COOKIE, a, cookieCurto);
      return res.redirect(303, destino);
    };
    // Anti login-CSRF: envio de outro site (ou sem origem) nem confere a senha.
    if (!envioDaTelaDeLogin(req.headers, d.origensDaTelaDeLogin ?? [])) {
      logger.warn('oidc: retomada recusada (envio de outra origem)');
      return comAviso('expirado');
    }
    const { email, password } = req.body ?? {};
    if (
      typeof email !== 'string' ||
      typeof password !== 'string' ||
      !email ||
      !password ||
      Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES
    ) {
      return comAviso('expirado');
    }
    const ctx = requestContext(req);
    let user;
    try {
      user = await d.auth.checkPassword(email, password, ctx);
    } catch (e) {
      if (e instanceof UnauthorizedException) return comAviso('credenciais');
      throw e;
    }
    if (user.status !== UserStatus.ACTIVE) {
      await d.access.audit({
        action: 'oidc.denied.inactive',
        targetUserId: user.id,
        metadata: { clientId, etapa: 'retomada' },
        ctx,
      });
      return comAviso('inativo');
    }
    res.cookie(
      RETOMADA_COOKIE,
      assinarRetomada(
        {
          s: user.publicId,
          a: 'pwd',
          l: marcouManterConectado(req.body),
          c: clientId,
        },
        d.jwtSecret,
      ),
      cookieCurto,
    );
    return res.redirect(303, destino);
  }

  const auditarLogin = (userId: number, metodo: string, i: any, req: Request) =>
    d.access.audit({
      action: 'oidc.login',
      actorUserId: userId,
      targetUserId: userId,
      metadata: { method: metodo, clientId: i.params?.client_id ?? null },
      ctx: requestContext(req),
    });

  r.get(
    '/interaction/:uid',
    seguro(async (req, res) => {
      if (!d.paginaMinima)
        return res.status(404).json({ message: 'Not Found' });
      const i = await interacao(req, res, req.params.uid);
      if (!i) return invalida(res, req.params.uid);
      const erro = typeof req.query.erro === 'string' ? req.query.erro : '';
      comScript(res, SCRIPT_ENTRAR);
      res.type('html').send(
        paginaLogin({
          acao: `${d.caminho}/interaction/${i.uid}`,
          erro: mensagemDeErro(erro || undefined),
          google: !!d.google,
        }),
      );
    }),
  );

  /**
   * Conclusão da retomada: a nova interação (do MESMO sistema) com um passe
   * válido e ainda não usado conclui o login sem pedir a senha de novo. Passe
   * ausente/vencido/usado ou conta inativa → a tela normal, com o aviso.
   */
  r.get(
    '/interaction/:uid/retomar',
    seguro(async (req, res) => {
      const i = await interacao(req, res, req.params.uid);
      if (!i) return invalida(res, req.params.uid);
      const t = lerRetomada(req.cookies?.[RETOMADA_COOKIE], d.jwtSecret);
      res.clearCookie(RETOMADA_COOKIE, { path: d.caminho });
      if (!t || t.c !== i.params?.client_id || !usados.usar(t.j, t.e))
        return voltar(res, i.uid, 'expirado');
      if (d.consumirPasse && !(await d.consumirPasse(t.j, t.e)))
        return voltar(res, i.uid, 'expirado');
      const p = d.pessoa ? await d.pessoa(t.s) : null;
      if (!p || p.status !== UserStatus.ACTIVE)
        return voltar(res, i.uid, 'expirado');
      await auditarLogin(p.id, t.a === 'pwd' ? 'password' : 'google', i, req);
      return d.provider.interactionFinished(
        req,
        res,
        { login: { accountId: t.s, amr: [t.a], remember: t.l } },
        { mergeWithLastSubmission: false },
      );
    }),
  );

  r.post(
    '/interaction/:uid/login',
    corpo,
    seguro(async (req, res) => {
      const i = await interacao(req, res, req.params.uid);
      if (!i) return retomarLogin(req, res, req.params.uid);
      const { email, password } = req.body ?? {};
      const lembrar = marcouManterConectado(req.body);
      if (
        typeof email !== 'string' ||
        typeof password !== 'string' ||
        !email ||
        !password ||
        Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES
      ) {
        return voltar(res, i.uid, 'credenciais');
      }
      const ctx = requestContext(req);
      let user;
      try {
        // Mesmas regras da 1c: senha única, bloqueio por conta, mensagem genérica.
        user = await d.auth.checkPassword(email, password, ctx);
      } catch (e) {
        if (e instanceof UnauthorizedException) {
          return voltar(res, i.uid, 'credenciais');
        }
        throw e;
      }
      if (user.status !== UserStatus.ACTIVE) {
        await d.access.audit({
          action: 'oidc.denied.inactive',
          targetUserId: user.id,
          metadata: { clientId: i.params?.client_id ?? null, etapa: 'login' },
          ctx,
        });
        return d.provider.interactionFinished(req, res, {
          error: 'access_denied',
          error_description: 'acesso não permitido',
        });
      }
      await auditarLogin(user.id, 'password', i, req);
      return d.provider.interactionFinished(
        req,
        res,
        {
          login: { accountId: user.publicId, amr: ['pwd'], remember: lembrar },
        },
        { mergeWithLastSubmission: false },
      );
    }),
  );

  r.post(
    '/interaction/:uid/abort',
    seguro(async (req, res) => {
      const i = await interacao(req, res, req.params.uid);
      if (!i) return invalida(res, req.params.uid);
      return d.provider.interactionFinished(req, res, {
        error: 'access_denied',
        error_description: 'login cancelado',
      });
    }),
  );

  r.post(
    '/interaction/:uid/google',
    corpo,
    seguro(async (req, res) => {
      const i = await interacao(req, res, req.params.uid);
      if (!i) {
        // Tela vencida: recomeça pelo sistema com o aviso (o Google é refeito no clique).
        const destino = d.destinoDaInteracaoPerdida
          ? await d.destinoDaInteracaoPerdida(req.params.uid)
          : null;
        if (!destino) return invalida(res, req.params.uid);
        res.cookie(AVISO_COOKIE, 'expirado', cookieCurto);
        return res.redirect(303, destino);
      }
      if (!d.google) return voltar(res, i.uid, 'google_off');
      const st = {
        state: randomToken(),
        nonce: randomToken(),
        verifier: randomToken(),
        uid: i.uid,
        exp: Date.now() + OAUTH_TTL_MS,
        lembrar: marcouManterConectado(req.body),
      };
      res.cookie(OIDC_GOOGLE_COOKIE, signState(st, d.jwtSecret), {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: `${d.caminho}/google`,
        maxAge: OAUTH_TTL_MS,
      });
      return res.redirect(
        303,
        d.googleProvider.authorizationUrl(d.google, {
          state: st.state,
          nonce: st.nonce,
          codeChallenge: pkceChallenge(st.verifier),
        }),
      );
    }),
  );

  r.get(
    '/google/callback',
    seguro(async (req, res) => {
      res.clearCookie(OIDC_GOOGLE_COOKIE, { path: `${d.caminho}/google` });
      const st = verifyState(req.cookies?.[OIDC_GOOGLE_COOKIE], d.jwtSecret);
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      if (!d.google || !st?.uid || !sameString(st.state, state)) {
        return invalida(res, st?.uid ?? null);
      }
      // A interação do cookie TEM de ser a do estado assinado (uid forjado → recusa).
      const i = await interacao(req, res, st.uid);
      if (!i) return invalida(res, st.uid);
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      if (req.query.error || !code) return voltar(res, i.uid, 'cancelled');

      const ctx = requestContext(req);
      try {
        const claims = await d.googleProvider.exchangeCode(
          d.google,
          code,
          st.verifier,
        );
        if (!sameString(claims.nonce, st.nonce)) {
          return voltar(res, i.uid, 'google');
        }
        // Regras da 1c: sem convite, hd, nunca duplicar, inativo não reativa.
        const user = await d.googleLogin.resolve(
          claims,
          d.google,
          undefined,
          ctx,
        );
        await auditarLogin(user.id, 'google', i, req);
        return d.provider.interactionFinished(
          req,
          res,
          {
            login: {
              accountId: user.publicId,
              amr: ['google'],
              remember: st.lembrar === true,
            },
          },
          { mergeWithLastSubmission: false },
        );
      } catch (error) {
        if (error instanceof GoogleRefusal) {
          return voltar(res, i.uid, error.code);
        }
        // Sem detalhes do Google no log (podem ecoar o code).
        logger.warn(
          `Falha no callback do Google (login central): ${(error as Error)?.name ?? 'erro'}`,
        );
        return voltar(res, i.uid, 'google');
      }
    }),
  );

  return r;
}
