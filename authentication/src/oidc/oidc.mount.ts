import { INestApplication, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import type { NextFunction, Request, Response } from 'express';
import { AccessService } from '../access/access.service';
import { LauncherService, safeLaunchUrl } from '../access/launcher.service';
import { AuthService } from '../auth/auth.service';
import { EmailService } from '../email/email.service';
import { lerRegraDoAdmin } from '../access/permissoes';
import { GoogleSettings, readGoogleSettings } from '../google/google.config';
import { GoogleIdentityProvider } from '../google/google-identity.provider';
import { GoogleLoginService } from '../google/google-login.service';
import { PrismaService } from '../prisma/prisma.service';
import { OidcAccounts } from './oidc-accounts';
import { loadClients } from './oidc-clients';
import { rotasDoConvite } from './oidc-convite';
import { readOidcSettings, OidcSettings } from './oidc.config';
import { chaveDoProxy } from '../common/client-ip';
import { InvitationsService } from '../invitations/invitations.service';
import { UsersService } from '../users/users.service';
import { rotasDoHub } from './oidc-hub';
import { rotasDeAdmin } from './oidc-hub-admin';
import { CLIENTE_MCP, rotaDoMcp } from '../mcp/analytics-mcp';
import { rotaDoPainelTv } from '../painel/painel-tv';
import { namespaceDoCache, storeRedis } from '../painel/painel-cache';
import { escopoDeSaida, rotaDeSairDoCliente } from './oidc-cliente-sair';
import { rotaDeSair } from './oidc-hub-sair';
import { SenhaService, rotasDaSenha } from './oidc-senha';
import { interacoes } from './oidc-interactions';
import { MemoriaDeInteracoes, hostReservado } from './oidc-interacao-memoria';
import { loadOidcModule } from './oidc-loader';
import {
  cspDoOidc,
  origensHttpsExatas,
  logoutSource,
  postLogoutSuccessSource,
  renderError,
} from './oidc-pages';
import { OidcLogoutService } from './oidc-logout.service';
import { criarDespachante } from './oidc-despachante';
import {
  AVISO_COOKIE,
  avisoValido,
  lerRetomada,
  PassesUsados,
  RETOMADA_COOKIE,
} from './oidc-retomada';
import { lerMaxHoras, OutboxWorker } from './oidc-outbox';
import { rotaDasFontes } from './oidc-fontes';
import { limitadorDoOidc } from './oidc-rate-limit';
import { filtroDoToken, registrarLogsDoToken } from './oidc-token-auth';
import { limparVencidos, prismaAdapter } from './prisma-adapter';

const SETE_DIAS = 7 * 24 * 60 * 60;

/**
 * Clientes de SESSÃO LONGA (decisão do Danilo: a TV fica sempre logada).
 * Lista FIXA no código, de propósito (nada de variável de ambiente, para não
 * abrir isso a outro cliente por engano). Para eles, o refresh token E o
 * grant valem SESSAO_LONGA_S e DESLIZAM: a cada refresh, o refresh novo e o
 * grant passam a vencer em "agora + SESSAO_LONGA_S". Em uso, nunca vence;
 * parado esse tempo, morre sozinho. O corte continua pela conta: status e
 * flag são conferidos em TODO refresh (findAccount). Os outros: 7 e 7 dias.
 */
export const CLIENTES_SESSAO_LONGA: readonly string[] = ['painel-tv'];
/** 90 dias. */
export const SESSAO_LONGA_S = 90 * 24 * 60 * 60;
const sessaoLonga = (clientId: unknown) =>
  typeof clientId === 'string' && CLIENTES_SESSAO_LONGA.includes(clientId);
/** Inatividade máxima da sessão SSO (D2 aprovada). */
export const INATIVIDADE_MAX = 24 * 60 * 60;
/**
 * "Manter conectado" (aprovado pelo Danilo em 25/11/2026): marcado no login,
 * a sessão SSO dura 30 dias desde o login, com 7 dias sem uso. Desmarcado
 * (padrão), a sessão é de navegador (cookie sem validade: acaba ao fechar) e
 * segue as 24 h / 7 dias de sempre. Inativação, flag e Sair derrubam igual.
 */
export const LEMBRAR_INATIVIDADE_MAX = 7 * 24 * 60 * 60;
export const LEMBRAR_ABSOLUTO = 30 * 24 * 60 * 60;
/** Intervalo do envio dos avisos de logout (Outbox). */
const OUTBOX_MS = 30 * 1000;
/** Quanto o login central lembra o sistema de origem de uma interação (uid → client_id). */
export const MEMORIA_INTERACAO_MS = 12 * 60 * 60 * 1000;
/** Intervalo da limpeza dos registros vencidos do OidcPayload. */
const LIMPEZA_MS = 60 * 60 * 1000;

/**
 * TTL da sessão SSO a cada uso. O provedor regrava a sessão em toda
 * requisição que a usa (autorização, end_session) com este TTL: a validade
 * passa a ser "agora + 24 h", sem passar dos 7 dias desde o login. Sessão sem
 * uso por 24 h vence; com uso, vence 7 dias depois do login.
 */
export function ttlDaSessao(
  loginTs: number | undefined,
  agora = Math.floor(Date.now() / 1000),
  lembrar = false,
): number {
  const absoluto = lembrar ? LEMBRAR_ABSOLUTO : SETE_DIAS;
  const inatividade = lembrar ? LEMBRAR_INATIVIDADE_MAX : INATIVIDADE_MAX;
  const restoAbsoluto = loginTs ? loginTs + absoluto - agora : absoluto;
  return Math.max(1, Math.min(inatividade, restoAbsoluto));
}

/**
 * Google DENTRO do login central: as mesmas credenciais e regras da 1c, mas
 * com o callback em OIDC_GOOGLE_REDIRECT_URI (…/auth/oidc/google/callback).
 * O destino pós-login da 1c não se aplica (o login volta pela interação):
 * só a conferência dele é dispensada. Sem a variável → só senha.
 */
function googleDoOidc(
  get: (n: string) => string | undefined,
  issuer: string,
): GoogleSettings | null {
  const redirect = safeLaunchUrl(get('OIDC_GOOGLE_REDIRECT_URI')?.trim());
  if (
    !redirect ||
    !new URL(redirect).pathname.endsWith('/oidc/google/callback')
  )
    return null;
  const s = readGoogleSettings((n) =>
    n === 'GOOGLE_OAUTH_REDIRECT_URI'
      ? redirect
      : n === 'GOOGLE_POST_LOGIN_REDIRECT'
        ? issuer
        : get(n),
  );
  return s.enabled ? s : null;
}

/** Configuração do oidc-provider. TUDO o que não usamos fica desligado. */
function configuracao(p: {
  s: OidcSettings;
  clients: unknown[];
  adapter: unknown;
  cookiePath: string;
  contas: OidcAccounts;
  policy: unknown;
  urlDaInteracao: (uid: string, ctx?: unknown, clientId?: unknown) => string;
  /** Chamado quando o provedor cria uma interação (uid → client_id). */
  aoCriarInteracao?: (uid: string, clientId: unknown) => void;
  /** URL do MCP (o único servidor de recursos, RFC 8707), ou null. */
  mcpUrl?: string | null;
  /** Erro invalid_target do provedor. */
  alvoInvalido?: () => Error;
}) {
  const cookie = {
    httpOnly: true,
    sameSite: 'lax',
    secure: true,
    path: p.cookiePath,
  };
  return {
    adapter: p.adapter,
    clients: p.clients,
    jwks: p.s.jwks,
    cookies: {
      keys: p.s.cookieKeys,
      names: {
        session: 'hub_sso',
        interaction: 'hub_interaction',
        resume: 'hub_resume',
      },
      long: { ...cookie, signed: true },
      short: { ...cookie, signed: true },
    },
    // Só authorization code, com PKCE obrigatório (S256 é o único método na v9).
    responseTypes: ['code'],
    pkce: { required: () => true },
    // (c) Autenticação dos clientes: client_secret_basic (decisão D3). O
    // client_secret_post fica ligado AQUI só para o provedor ler o segredo do
    // corpo, mas o filtro do /token (oidc-token-auth) o recusa para todos
    // menos o conector do Claude (analytics-mcp), que manda o segredo no corpo.
    clientAuthMethods: ['client_secret_basic', 'client_secret_post'],
    // Sem CORS de navegador nos endpoints dos clientes (token/userinfo são
    // chamados pelo servidor do cliente, nunca pelo navegador).
    clientBasedCORS: () => false,
    features: {
      devInteractions: { enabled: false },
      registration: { enabled: false },
      introspection: { enabled: false },
      // A revogação entra no D3, só se ele precisar.
      revocation: { enabled: false },
      // Back-channel: ligado para o id_token levar o sid e o discovery anunciar
      // o suporte. As URIs NÃO são passadas ao provedor (ele enviaria direto,
      // sem fila): o envio é do OutboxWorker, com novas tentativas e alerta.
      backchannelLogout: { enabled: true },
      rpInitiatedLogout: {
        enabled: true,
        logoutSource,
        postLogoutSuccessSource,
      },
      // Resource indicators (RFC 8707): o ÚNICO servidor de recursos é o MCP
      // do Analytics, e só para o cliente analytics-mcp (o Claude manda
      // resource=<URL do MCP>). O token sai opaco, com aud = a URL do MCP.
      // Qualquer outro resource → invalid_target, como antes.
      resourceIndicators: {
        enabled: true,
        useGrantedResource: async () => true,
        getResourceServerInfo: async (
          _ctx: unknown,
          indicador: string,
          client: { clientId?: string },
        ) => {
          if (
            p.mcpUrl &&
            client?.clientId === CLIENTE_MCP &&
            indicador === p.mcpUrl
          ) {
            return {
              scope: 'openid email profile',
              audience: p.mcpUrl,
              accessTokenFormat: 'opaque',
              accessTokenTTL: 600,
            };
          }
          throw p.alvoInvalido
            ? p.alvoInvalido()
            : new Error('resource indicator desconhecido');
        },
      },
    },
    renderError,
    scopes: ['openid', 'email', 'profile'],
    claims: {
      // 'nps' (perfil do NPS, v1) só sai para o cliente 'nps': quem decide é
      // OidcAccounts.findAccount (os outros clientes nunca a recebem).
      openid: ['sub', 'nps'],
      email: ['email', 'email_verified'],
      profile: ['name'],
    },
    // As claims dos escopos vão no id_token (D5), não só no userinfo.
    conformIdTokenClaims: false,
    enabledJWA: { idTokenSigningAlgValues: ['RS256'] },
    ttl: {
      AuthorizationCode: 60,
      AccessToken: 600,
      IdToken: 600,
      // Sessão longa (deslizante) só para CLIENTES_SESSAO_LONGA; os outros 7 dias.
      RefreshToken: (_ctx: unknown, token: any, client: any) =>
        sessaoLonga(client?.clientId ?? token?.clientId)
          ? SESSAO_LONGA_S
          : SETE_DIAS,
      Grant: (_ctx: unknown, grant: any, client: any) =>
        sessaoLonga(client?.clientId ?? grant?.clientId)
          ? SESSAO_LONGA_S
          : SETE_DIAS,
      // (d) 7 dias, com expiração por 24 h de inatividade.
      Session: (
        _ctx: unknown,
        session: { loginTs?: number; lembrar?: boolean },
      ) => ttlDaSessao(session?.loginTs, undefined, session?.lembrar === true),
      Interaction: 60 * 60,
    },
    // Refresh token para quem tem o grant refresh_token (o hub), rotativo, e
    // com validade própria de 7 dias (não cai junto com a sessão SSO; a cada
    // refresh, status e flag são conferidos de novo em findAccount).
    issueRefreshToken: async (_ctx: unknown, client: any) =>
      client.grantTypeAllowed('refresh_token'),
    rotateRefreshToken: true,
    expiresWithSession: async () => false,
    findAccount: p.contas.findAccount,
    loadExistingGrant: p.contas.loadExistingGrant,
    interactions: {
      policy: p.policy,
      url: (
        _ctx: unknown,
        i: { uid: string; params?: { client_id?: unknown } },
      ) => {
        p.aoCriarInteracao?.(i.uid, i.params?.client_id);
        return p.urlDaInteracao(i.uid, _ctx, i.params?.client_id);
      },
    },
  };
}

/**
 * Política de interação: só o prompt de login (sem consentimento, D6), mais
 * uma checagem: sessão SSO cuja pessoa deixou de estar ATIVA não vale, e o
 * login é pedido de novo (lá a recusa vira access_denied, com auditoria).
 */
function politica(interactionPolicy: any) {
  const { Check, base } = interactionPolicy;
  const policy = base();
  policy.remove('consent');
  policy
    .get('login')
    .checks.push(
      new Check(
        'conta_indisponivel',
        'a sessão não tem mais uma conta válida',
        'login_required',
        (ctx: any) =>
          !!ctx.oidc.session.accountId && !ctx.oidc.account
            ? Check.REQUEST_PROMPT
            : Check.NO_NEED_TO_PROMPT,
      ),
    );
  return policy;
}

/** Origens para onde um formulário do /oidc pode terminar (CSP form-action). */
export function origensDosFormularios(
  issuer: URL,
  clients: Record<string, any>[],
  google: boolean,
  // Destinos FINAIS conhecidos depois do callback de um cliente (ex.: o front
  // do Analytics, para onde o callback dele redireciona). O form-action vale
  // também para os redirecionamentos depois do envio do form de login (o
  // Chrome confere a cadeia toda até a página final): um host final fora
  // desta lista deixa o login parado em "Entrando…", sem erro na tela. Não há
  // página intermediária: todo sistema novo cujo callback termina noutro host
  // entra em OIDC_FORM_ACTION_EXTRA.
  extras: string[] = [],
) {
  const origens = [issuer.origin, ...extras];
  if (google) origens.push('https://accounts.google.com');
  for (const c of clients) {
    for (const u of [
      ...(c.redirect_uris ?? []),
      ...(c.post_logout_redirect_uris ?? []),
    ]) {
      origens.push(new URL(u).origin);
    }
  }
  return origens;
}

/**
 * Envio dos avisos de logout do Outbox (uma passada por vez): NA HORA, quando
 * um aviso é gravado (Sair, troca de senha, inativação, retirada de flag), e a
 * cada OUTBOX_MS para as novas tentativas das falhas. As primeiras novas
 * tentativas (5 s, 10 s) são mais curtas que o intervalo: o worker pede uma
 * passada extra na hora certa, em vez de esperar o próximo ciclo.
 */
function agendarOutbox(app: INestApplication, worker: OutboxWorker) {
  const logger = new Logger('OIDC');
  const passada = criarDespachante(
    () => worker.rodarUmaVez(),
    (e) =>
      logger.error(
        `ALERTA oidc: worker do Outbox falhou (${(e as Error)?.name ?? 'erro'})`,
      ),
  );
  worker.definirNovaPassada((ms) => {
    // Folga de 0,5 s para o nextAttemptAt já ter passado quando a passada rodar.
    if (ms < OUTBOX_MS) setTimeout(passada, ms + 500).unref();
  });
  app.get(OidcLogoutService, { strict: false })?.definirEnvioImediato(passada);
  const timer = setInterval(passada, OUTBOX_MS);
  timer.unref();
  app.getHttpServer().on('close', () => clearInterval(timer));
}

/** (Limpeza) agenda a remoção periódica dos registros vencidos. */
function agendarLimpeza(app: INestApplication, prisma: PrismaClient) {
  const logger = new Logger('OIDC');
  const timer = setInterval(() => {
    limparVencidos(prisma)
      .then(
        (n) =>
          n && logger.log(`oidc: limpeza removeu ${n} registro(s) vencido(s)`),
      )
      .catch((e) =>
        logger.warn(`oidc: limpeza falhou (${(e as Error)?.name ?? 'erro'})`),
      );
  }, LIMPEZA_MS);
  timer.unref();
  app.getHttpServer().on('close', () => clearInterval(timer));
}

/**
 * "Manter conectado": o provedor só grava `transient` quando o login vem
 * com remember=false, e as sessões criadas ANTES desta versão também não o
 * têm. Por isso a marca é um campo PRÓPRIO, `lembrar`, gravado só nos
 * logins com a caixa marcada: uma sessão antiga nunca ganha os 30 dias.
 */
export function marcarManterConectado(provider: any): void {
  const Sessao = provider.Session;
  const campos: string[] = Sessao.IN_PAYLOAD;
  if (!campos.includes('lembrar')) {
    Object.defineProperty(Sessao, 'IN_PAYLOAD', {
      configurable: true,
      get: () => [...campos, 'lembrar'],
    });
  }
  // A sessão NUNCA é `transient` (nem as já gravadas, ao serem lidas): com a
  // caixa desmarcada o cookie hub_sso também é persistente, com a validade da
  // sessão (24 h sem uso, 7 dias). Cookie "de navegador" sumia ao fechar o
  // navegador enquanto o HUB seguia logado: o cartão caía no /entrar (01/12).
  if (!Object.getOwnPropertyDescriptor(Sessao.prototype, 'transient')) {
    Object.defineProperty(Sessao.prototype, 'transient', {
      configurable: true,
      get: () => undefined,
      set: () => {},
    });
  }
  const original = Sessao.prototype.loginAccount;
  Sessao.prototype.loginAccount = function (details: { transient?: boolean }) {
    original.call(this, { ...details, transient: false });
    if (details?.transient) delete this.lembrar;
    else this.lembrar = true;
  };
}

/**
 * Monta o provedor OIDC em /oidc (o proxy do Analytics já tira o /auth).
 * O issuer é FIXO (OIDC_ISSUER): caminho, host e protocolo de TODAS as URLs
 * saem dele, nunca da requisição. Sem as variáveis, SÓ o OIDC desliga: /oidc
 * responde 503 e o resto do serviço segue normal. Devolve o provedor (ou null).
 *
 * Tem de ser chamado ANTES do app.enableCors e do app.init/listen: assim o
 * /oidc não herda o CORS das rotas /api nem o body parser do Nest (o provedor
 * lê o corpo cru; as interações têm o parser delas).
 */
export async function mountOidc(
  app: INestApplication,
  // Só os testes mudam: o worker do Outbox (rodado à mão) e o rate limit
  // (as suítes funcionais fazem dezenas de logins do mesmo IP).
  opcoes: { iniciarOutbox?: boolean; limitarTaxa?: boolean } = {},
): Promise<any | null> {
  const logger = new Logger('OIDC');
  const config = app.get(ConfigService);
  const get = (n: string) => config.get<string>(n);
  const express = app.getHttpAdapter().getInstance();
  const s = readOidcSettings(get);

  if (!s.enabled) {
    logger.warn(s.resumo);
    express.use('/oidc', (_req: Request, res: Response) => {
      res.status(503).json({ message: 'Login central indisponível' });
    });
    return null;
  }

  const prisma = app.get(PrismaService).prismaOnline;
  const access = app.get(AccessService, { strict: false });
  const cl = await loadClients(prisma, get);
  const issuer = new URL(s.issuer);
  // Ex.: issuer https://hub.lhgmoteis.com.br/auth/oidc → caminho /auth/oidc.
  const caminho = issuer.pathname.replace(/\/$/, '');
  const cookiePath = caminho.replace(/\/oidc$/, '') || '/';

  const google = googleDoOidc(get, s.issuer);
  const paginaMinima = get('OIDC_MINIMAL_LOGIN_PAGE') === 'true';
  const paginaHub = safeLaunchUrl(get('OIDC_LOGIN_PAGE_URL')?.trim());
  const urlDaInteracao = (uid: string, erro?: string) => {
    const u = paginaHub
      ? `${paginaHub}?uid=${encodeURIComponent(uid)}`
      : `${caminho}/interaction/${encodeURIComponent(uid)}`;
    if (!erro) return u;
    return `${u}${u.includes('?') ? '&' : '?'}erro=${encodeURIComponent(erro)}`;
  };

  // Retomada do login com a tela vencida (oidc-retomada.ts): na NOVA interação,
  // um passe válido do mesmo sistema leva direto à conclusão (/retomar); um
  // aviso pendente vai para a tela (e é apagado). Senão, a tela normal.
  const jwtSecret = get('JWT_SECRET')!;
  const passesUsados = new PassesUsados();
  const urlDaNovaInteracao = (uid: string, ctx?: any, clientId?: unknown) => {
    const ler = (n: string): unknown => {
      try {
        return ctx?.cookies?.get(n, { signed: false });
      } catch {
        return undefined;
      }
    };
    const passe = lerRetomada(ler(RETOMADA_COOKIE), jwtSecret);
    if (passe && passe.c === clientId)
      return `${caminho}/interaction/${encodeURIComponent(uid)}/retomar`;
    const aviso = ler(AVISO_COOKIE);
    if (avisoValido(aviso)) {
      try {
        ctx.cookies.set(AVISO_COOKIE, null, { path: caminho, signed: false });
      } catch {
        // sem cookie para apagar: o aviso vence sozinho em 2 min
      }
      return urlDaInteracao(uid, aviso);
    }
    return urlDaInteracao(uid);
  };

  // Interação vencida/concluída (ex.: 2º envio do form): saída pelo sistema
  // dono do uid. uid → client_id em memória (60 min); destino do BANCO.
  // 12 h (não só os 60 min da interação): a tela de login pode ficar aberta horas;
  // com o sistema de origem conhecido, o "Entrar" vencido é retomado (oidc-retomada.ts).
  const memoria = new MemoriaDeInteracoes(MEMORIA_INTERACAO_MS);
  const portalBase =
    safeLaunchUrl(get('HUB_BASE_URL')) ??
    safeLaunchUrl(get('INVITE_LINK_BASE_URL')) ??
    safeLaunchUrl(get('HUB_PORTAL_URL'));
  const portalDoHub = portalBase ? `${new URL(portalBase).origin}/` : null;
  const destinoDaInteracaoPerdida = async (uid: string | null) => {
    const clientId = memoria.clienteDe(uid);
    if (!clientId) return null; // b2
    // O próprio portal (client 'hub'): a raiz do portal, que recomeça o login sozinho.
    if (clientId === 'hub') return portalDoHub;
    const c = await prisma.oidcClient
      .findUnique({
        where: { clientId },
        select: { system: { select: { launchUrl: true, active: true } } },
      })
      .catch(() => null);
    const url = c?.system?.active ? safeLaunchUrl(c.system.launchUrl) : null;
    // b1 só com https válido e host real (o seed de homologação usa *.invalid).
    return url && !hostReservado(url) ? url : null;
  };

  // URL pública EXATA do MCP do Analytics (ANALYTICS_MCP_URL, https), ou null.
  const urlMcp = origensHttpsExatas(get('ANALYTICS_MCP_URL')).length
    ? get('ANALYTICS_MCP_URL')!.trim().replace(/\/+$/, '')
    : null;
  const oidc = await loadOidcModule();
  const Provider = oidc.default ?? oidc.Provider;
  const contas = new OidcAccounts(prisma, access, oidc.errors);
  const provider = new Provider(
    s.issuer,
    configuracao({
      s,
      clients: cl.clients,
      adapter: prismaAdapter(prisma),
      cookiePath,
      contas,
      policy: politica(oidc.interactionPolicy),
      urlDaInteracao: urlDaNovaInteracao,
      aoCriarInteracao: (uid, clientId) => memoria.registrar(uid, clientId),
      mcpUrl: urlMcp,
      alvoInvalido: () => new oidc.errors.InvalidTarget(),
    }),
  );
  provider.proxy = true;
  // Grant DESLIZANTE da sessão longa: o provedor não regrava o grant no
  // refresh (o TTL dele seria um teto desde o login). A cada refresh token
  // salvo de um cliente de sessão longa (a rotação cria um novo a cada uso),
  // o grant passa a vencer em "agora + SESSAO_LONGA_S", junto com o refresh.
  provider.on('refresh_token.saved', (token: any) => {
    if (!sessaoLonga(token?.clientId) || !token?.grantId) return;
    void (async () => {
      const grant = await provider.Grant.find(token.grantId);
      if (!grant) return;
      grant.exp = Math.floor(Date.now() / 1000) + SESSAO_LONGA_S;
      await grant.save();
    })().catch((e: Error) =>
      logger.warn(
        `oidc: falha ao renovar o grant de sessão longa (${e?.name ?? 'erro'})`,
      ),
    );
  });
  // Motivo dos erros do /token no log (sem segredo); método nos sucessos do MCP.
  registrarLogsDoToken(provider, [CLIENTE_MCP]);
  // O sid vai SEMPRE no id_token (o cliente casa o logout token com a sessão
  // dele). O provedor só o põe quando a URI de back-channel está cadastrada
  // NELE, mas aí ele mesmo enviaria, sem fila; as URIs ficam só no banco e
  // quem envia é o OutboxWorker.
  provider.Client.prototype.includeSid = () => true;
  marcarManterConectado(provider);

  // Logout no HUB ("sair de tudo"): depois do end_session e ANTES de a
  // resposta sair, revoga os grants de todos os clientes da sessão (o
  // provedor não revoga os que têm refresh próprio) e enfileira os avisos.
  const logout = app.get(OidcLogoutService, { strict: false });
  provider.use(async (ctx: any, next: () => Promise<void>) => {
    await next();
    if (
      ctx.oidc?.route === 'end_session_confirm' &&
      ctx.oidc.params?.logout &&
      ctx.status === 303
    ) {
      try {
        await logout.aposLogoutCompleto(ctx.oidc.session);
      } catch (e) {
        logger.error(
          `ALERTA oidc: falha ao encerrar o logout (${(e as Error)?.name ?? 'erro'})`,
        );
      }
    }
  });
  const callback = provider.callback();
  const csp = cspDoOidc(
    origensDosFormularios(issuer, cl.clients, !!google, [
      // o front do Analytics (homolog: analytics-front-dev; prod: analytics-front)
      ...origensHttpsExatas(get('ANALYTICS_PUBLIC_URL')),
      ...origensHttpsExatas(get('OIDC_FORM_ACTION_EXTRA')),
    ]),
  );

  express.use('/oidc', (req: Request, res: Response, next: NextFunction) => {
    // O provedor monta as URLs a partir do caminho de montagem e do host da
    // requisição. Aqui eles são FIXADOS no issuer: o caminho completo (com o
    // /auth que o proxy tirou) e o host/protocolo públicos. Os cabeçalhos
    // X-Forwarded-Host/Proto do cliente são sobrescritos, nunca confiados.
    // (b) O X-Forwarded-For NÃO é usado: auditoria e bloqueio usam o req.ip
    // do Express (trust proxy do serviço), nunca o ctx.ip do provedor.
    req.originalUrl = caminho + req.url;
    req.headers['x-forwarded-host'] = issuer.host;
    req.headers['x-forwarded-proto'] = issuer.protocol.replace(':', '');
    // (e) CSP próprio do /oidc (substitui o do helmet global) e cabeçalhos
    // mais restritos que os do resto do serviço.
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=()',
    );
    next();
  });
  // Fontes das páginas (font-src 'self'): antes do rate limit, para que o
  // carregamento da página não gaste a cota de tentativas do IP.
  express.use(
    '/oidc/fontes',
    rotaDasFontes((m) => logger.warn(m)),
  );
  // Rate limit por IP REAL (o bloqueio principal continua por conta).
  if (opcoes.limitarTaxa !== false) express.use('/oidc', limitadorDoOidc());
  express.use(
    '/oidc',
    interacoes({
      provider,
      auth: app.get(AuthService, { strict: false }),
      access,
      googleProvider: app.get(GoogleIdentityProvider, { strict: false }),
      googleLogin: app.get(GoogleLoginService, { strict: false }),
      google,
      jwtSecret,
      caminho,
      paginaMinima,
      urlDaInteracao,
      destinoDaInteracaoPerdida,
      portalDoHub,
      clienteDaInteracaoPerdida: (uid) => memoria.clienteDe(uid),
      pessoa: (publicId) =>
        prisma.user
          .findUnique({
            where: { publicId },
            select: { id: true, status: true },
          })
          .catch(() => null),
      passesUsados,
      // Uso único também entre instâncias (troca do deploy): o jti no banco,
      // com validade (a limpeza periódica apaga os vencidos).
      consumirPasse: (j, ate) =>
        prisma.oidcPayload
          .create({
            data: {
              id: j,
              type: 'RetomadaUsada',
              payload: {},
              expiresAt: new Date(ate),
            },
          })
          .then(() => true)
          .catch(() => false),
      origensDaTelaDeLogin: [
        issuer.origin,
        ...(paginaHub ? [new URL(paginaHub).origin] : []),
      ],
    }),
  );
  // Rotas para o portal: lista de sistemas (Bearer) e troca de senha.
  express.use(
    '/oidc',
    rotasDoHub({
      provider,
      prisma,
      launcher: app.get(LauncherService, { strict: false }),
      auth: app.get(AuthService, { strict: false }),
      jwtSecret: get('JWT_SECRET')!,
      caminho,
    }),
  );
  // 2g: administração de pessoas e convites pelo portal (Bearer + ADMIN LHG
  // + x-hub-proxy-key). Sem os serviços no app (ex.: apps de teste mínimos),
  // as rotas não sobem; o resto do login central segue igual.
  const opcional = <T>(tipo: new (...a: any[]) => T): T | null => {
    try {
      return app.get(tipo, { strict: false });
    } catch {
      return null;
    }
  };
  const users = opcional(UsersService);
  const invitations = opcional(InvitationsService);
  // Página de aceite do convite (o link é INVITE_LINK_BASE_URL#<token>).
  if (invitations) {
    const portal =
      safeLaunchUrl(get('HUB_BASE_URL')) ??
      safeLaunchUrl(get('INVITE_LINK_BASE_URL'));
    express.use(
      '/oidc',
      rotasDoConvite({
        invitations,
        caminho,
        entrar: portal ? `${new URL(portal).origin}/entrar` : null,
      }),
    );
  }
  // E-mail pelo Resend (RESEND_API_KEY); sem a chave, nada é enviado.
  const email = new EmailService(get);
  // Quem usa o painel admin do HUB: perfil ADMIN/LHG (padrão) ou a
  // permissão 'hub-admin' (HUB_ADMIN_REGRA=flag). Lida no boot.
  const regra = lerRegraDoAdmin(get('HUB_ADMIN_REGRA'));
  if (users && invitations) {
    express.use(
      '/oidc',
      rotasDeAdmin({
        provider,
        prisma,
        users,
        invitations,
        email,
        access,
        regra,
      }),
    );
  }
  logger.log(
    `oidc: admin do HUB por ${regra === 'flag' ? "flag (permissão 'hub-admin')" : 'perfil (ADMIN/LHG)'}`,
  );
  logger.log(
    `oidc: e-mail=${email.configurado ? 'ok' : 'desligado (sem RESEND_API_KEY)'}`,
  );
  // "Esqueci a senha" (o link é {issuer}/senha/nova#<token>); volta ao HUB.
  const portalDaSenha =
    safeLaunchUrl(get('HUB_BASE_URL')) ??
    safeLaunchUrl(get('INVITE_LINK_BASE_URL'));
  express.use(
    '/oidc',
    rotasDaSenha({
      servico: new SenhaService({
        prisma,
        access,
        logout,
        email,
        issuer: s.issuer,
      }),
      caminho,
      hub: portalDaSenha ? new URL(portalDaSenha).origin : null,
    }),
  );
  logger.log(
    `oidc: admin do HUB=${!users || !invitations ? 'indisponível' : chaveDoProxy() ? 'ok' : 'FECHADO (sem HUB_PROXY_KEY)'}`,
  );
  // "Sair" do portal servidor → servidor (sem a página do end_session).
  express.use('/oidc', rotaDeSair({ provider, prisma, logout, access }));
  // "Sair" de qualquer cliente servidor → servidor (client_secret_basic +
  // id_token_hint): nenhuma página no navegador.
  const escopo = escopoDeSaida(get('OIDC_CLIENTE_SAIR_ESCOPO'));
  express.use(
    '/oidc',
    rotaDeSairDoCliente({ provider, prisma, logout, access, escopo }),
  );
  logger.log(`oidc: saída do cliente (/cliente/sair) com escopo=${escopo}`);
  // MCP do LHG Analytics (conector do Claude): só com ANALYTICS_MCP_URL (a
  // URL pública exata, https) e o JWT_SECRET; sem eles, /mcp não existe.
  const segredoJwt = get('JWT_SECRET');
  if (urlMcp && segredoJwt) {
    express.use(
      '/mcp',
      rotaDoMcp({
        provider,
        prisma,
        access,
        urlPublica: urlMcp,
        issuer: s.issuer,
        jwtSecret: segredoJwt,
        timeoutMs:
          Number(get('MCP_LHG_API_TIMEOUT_MS')) > 0
            ? Number(get('MCP_LHG_API_TIMEOUT_MS'))
            : undefined,
        timeoutCategoriasMs:
          Number(get('MCP_CATEGORIAS_TIMEOUT_MS')) > 0
            ? Number(get('MCP_CATEGORIAS_TIMEOUT_MS'))
            : undefined,
        lhgApiUrl:
          get('LHG_API_INTERNAL_URL')?.trim() || 'http://127.0.0.1:3010',
      }),
    );
  }
  logger.log(
    `mcp: ${urlMcp && segredoJwt ? 'ATIVO' : 'desligado (sem ANALYTICS_MCP_URL)'}`,
  );
  // Dados do Painel TV (servidor → servidor, só leitura): só com o SHA-256 do
  // token de serviço no Render (PAINEL_TV_TOKEN_SHA256, 64 hex); sem ele,
  // /painel não existe.
  const hashPainel = (get('PAINEL_TV_TOKEN_SHA256') ?? '').trim();
  const painelAtivo = /^[0-9a-fA-F]{64}$/.test(hashPainel) && !!segredoJwt;
  if (painelAtivo) {
    // Meses fechados do histórico no MESMO Redis do cache de KPIs (REDIS_URL,
    // namespace CACHE_PREFIX); sem ele, só memória. Pré-aquecimento dos últimos
    // meses fechados após subir (PAINEL_PREAQUECER_MS; -1 desliga).
    const redisUrl = (get('REDIS_URL') ?? '').trim();
    const preaquecer = Number(get('PAINEL_PREAQUECER_MS') ?? 30_000);
    // Tempo por chamada ao lhg-api nos MESES FECHADOS (padrão 300 s no painel);
    // o mês corrente continua com 100 s.
    const timeoutFechado = Number(get('PAINEL_LHG_API_TIMEOUT_MS'));
    express.use(
      '/painel',
      rotaDoPainelTv({
        access,
        tokenSha256: hashPainel,
        jwtSecret: segredoJwt!,
        lhgApiUrl:
          get('LHG_API_INTERNAL_URL')?.trim() || 'http://127.0.0.1:3010',
        store: redisUrl
          ? storeRedis(redisUrl, namespaceDoCache(process.env))
          : undefined,
        preaquecerMs:
          Number.isFinite(preaquecer) && preaquecer >= 0 ? preaquecer : null,
        timeoutFechadoMs: timeoutFechado > 0 ? timeoutFechado : undefined,
      }),
    );
  }
  logger.log(
    `painel-tv: ${painelAtivo ? 'ATIVO' : 'desligado (sem PAINEL_TV_TOKEN_SHA256)'}`,
  );
  // Segredo no corpo (client_secret_post) só para o conector do Claude.
  express.use('/oidc/token', filtroDoToken([CLIENTE_MCP]));
  express.use('/oidc', (req: Request, res: Response) => callback(req, res));

  agendarLimpeza(app, prisma);
  const maxHoras = lerMaxHoras(get('OIDC_OUTBOX_MAX_HORAS'));
  const worker = new OutboxWorker(
    prisma,
    access,
    s.issuer,
    s.jwks.keys[0],
    maxHoras,
  );
  if (opcoes.iniciarOutbox !== false) agendarOutbox(app, worker);

  logger.log(
    `${s.resumo} clientes=${cl.ativos} ativo(s)` +
      `${cl.semSegredo ? `, ${cl.semSegredo} sem segredo (desligado)` : ''}` +
      `${cl.invalidos ? `, ${cl.invalidos} com redirect inválida (desligado)` : ''}` +
      ` google=${google ? 'ok' : 'desligado'}` +
      ` tela=${paginaHub ? 'hub(https)' : paginaMinima ? 'mínima(homologação)' : 'NENHUMA'}` +
      ` outbox=${maxHoras}h`,
  );
  return provider;
}
