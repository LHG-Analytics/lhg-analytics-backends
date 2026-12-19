// Perfil do NPS gerido pelo HUB (19/12/2026): papel e unidade no acesso 'nps'
// (SystemAccess.config), dados pela ficha ou pelo convite do painel; a claim
// "nps" (v1) SÓ no id_token/userinfo do cliente 'nps'; validação dos valores;
// 'admin' do NPS só por hub-admin; auditoria com antes e depois; back-channel
// ao trocar o perfil e ao revogar a flag. No banco migrado de verdade, com o
// app montado como o main.ts. Chaves e segredos de TESTE gerados aqui.
import { INestApplication, Logger } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import * as request from 'supertest';
import { InvitationsService } from '../invitations/invitations.service';
import { apagarSchema, cliente, migrar, novoSchema } from './db-helpers';
import { Pote, fluxo, lerJwt, subirComoMain } from './oidc-harness';

const ISSUER = 'https://hub.exemplo.invalid/auth/oidc';
const SENHA = 'senha-de-teste-123';
const segredo = () => crypto.randomBytes(32).toString('hex');
const CHAVE = segredo();
const CLIENTES = {
  hub: { segredo: segredo(), redirect: 'https://hub.exemplo.invalid/cb' },
  nps: { segredo: segredo(), redirect: 'https://nps.exemplo.invalid/cb' },
  teste: { segredo: segredo(), redirect: 'https://teste.exemplo.invalid/cb' },
};
const VARS = {
  OIDC_ISSUER: ISSUER,
  OIDC_JWKS: JSON.stringify({
    keys: [
      {
        ...crypto
          .generateKeyPairSync('rsa', { modulusLength: 2048 })
          .privateKey.export({ format: 'jwk' }),
        kid: 'chave-nps',
      },
    ],
  }),
  OIDC_COOKIE_KEYS: [segredo(), segredo()].join(','),
  OIDC_CLIENT_SECRET_HUB: CLIENTES.hub.segredo,
  OIDC_CLIENT_SECRET_NPS: CLIENTES.nps.segredo,
  OIDC_CLIENT_SECRET_TESTE: CLIENTES.teste.segredo,
  OIDC_MINIMAL_LOGIN_PAGE: 'true',
  HUB_PROXY_KEY: CHAVE,
  HUB_ADMIN_REGRA: 'flag',
  INVITE_LINK_BASE_URL: 'https://hub.exemplo.invalid/convite',
};
const BC_NPS = 'https://nps.exemplo.invalid/auth/hub/backchannel';

describe('perfil do NPS gerido pelo HUB (claim "nps", só no cliente nps)', () => {
  let url: string;
  let db: ReturnType<typeof cliente>;
  let app: INestApplication;
  let srv: any;
  let f: ReturnType<typeof fluxo>;
  const espioes: jest.SpyInstance[] = [];
  let n = 0;

  async function pessoa(
    tag: string,
    acessos: { systemKey: string; config?: any }[] = [
      { systemKey: 'analytics' },
    ],
  ) {
    return db.user.create({
      data: {
        email: `${tag}-${++n}@example.invalid`,
        name: `Pessoa ${tag}`,
        password: bcrypt.hashSync(SENHA, 4),
        role: 'GERENTE_GERAL',
        unit: 'TOUT',
        systemAccesses: { create: acessos },
      },
    });
  }
  /** Admin do painel (regra 'flag'); com `dono`, também pode dar 'admin' do NPS. */
  const adminDoHub = (tag: string) =>
    pessoa(tag, [{ systemKey: 'analytics' }, { systemKey: 'hub-admin' }]);
  async function tokenDo(email: string) {
    const { tokens } = await f.entrar(new Pote(), 'hub', email, SENHA);
    return tokens.access_token as string;
  }
  const chamar = (
    m: 'get' | 'post' | 'put',
    caminho: string,
    token: string,
    corpo?: unknown,
  ) => {
    const r = request(srv)
      [m](`/oidc/hub/admin${caminho}`)
      .set('x-hub-proxy-key', CHAVE)
      .set('x-hub-client-ip', '203.0.113.9')
      .set('Authorization', `Bearer ${token}`);
    return corpo === undefined ? r : r.send(corpo as object);
  };
  const acessoNps = (userId: number) =>
    db.systemAccess.findFirst({
      where: { userId, systemKey: 'nps', revokedAt: null },
    });
  const auditoria = (targetUserId: number) =>
    db.auditEvent.findMany({
      where: { targetUserId, systemKey: 'nps' },
      orderBy: { id: 'asc' },
      select: { action: true, metadata: true, actorUserId: true },
    });
  const fila = (sub: string) =>
    db.outbox.findMany({ where: { sub }, orderBy: { id: 'asc' } });
  const idToken = (tokens: any) => lerJwt(tokens.id_token).payload;

  beforeAll(async () => {
    url = novoSchema('tnps');
    expect(migrar(url).ok).toBe(true);
    process.env.SUPABASE_URL_USERS = url;
    db = cliente(url);
    await db.system.upsert({
      where: { key: 'nps' },
      create: { key: 'nps', name: 'NPS' },
      update: {},
    });
    await db.oidcClient.createMany({
      data: [
        {
          clientId: 'hub',
          name: 'HUB',
          redirectUris: [CLIENTES.hub.redirect],
        },
        {
          clientId: 'nps',
          name: 'NPS',
          systemKey: 'nps',
          redirectUris: [CLIENTES.nps.redirect],
          backchannelLogoutUri: BC_NPS,
        },
        {
          clientId: 'teste',
          name: 'Teste',
          systemKey: 'analytics',
          redirectUris: [CLIENTES.teste.redirect],
        },
      ],
    });
    for (const m of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      espioes.push(jest.spyOn(Logger.prototype, m).mockImplementation());
    }
    for (const m of ['log', 'warn', 'error', 'info'] as const) {
      espioes.push(jest.spyOn(console, m).mockImplementation());
    }
    // O back-channel nunca sai para a rede: o aviso fica na fila (Outbox).
    const fetchReal = global.fetch;
    espioes.push(
      jest
        .spyOn(global, 'fetch')
        .mockImplementation(async (alvo: any, init?: any) =>
          String(alvo).startsWith('https://nps.exemplo.invalid')
            ? new Response('', { status: 503 })
            : fetchReal(alvo, init),
        ),
    );
    Object.assign(process.env, VARS);
    ({ app } = await subirComoMain(undefined, {
      providers: [InvitationsService],
    }));
    srv = app.getHttpServer();
    f = fluxo(srv, ISSUER, CLIENTES);
  });

  afterAll(async () => {
    await app?.close();
    espioes.forEach((e) => e.mockRestore());
    for (const k of Object.keys(VARS)) delete process.env[k];
    await db.$disconnect();
    await apagarSchema(url);
  });

  it('GET /eu traz as opções do NPS (papéis e as 5 unidades de produção, sem *-teste)', async () => {
    const a = await adminDoHub('eu');
    const r = await chamar('get', '/eu', await tokenDo(a.email)).expect(200);
    expect(r.body.opcoesNps).toEqual({
      papeis: ['admin', 'gerente', 'recepcao'],
      unidades: [
        'tout',
        'lush-ipiranga',
        'lush-lapa',
        'altana',
        'andar-de-cima',
      ],
    });
  });

  it('ligar o NPS sem perfil → 400 NPS_PROFILE_REQUIRED; valores inválidos → 400 INVALID_NPS_PROFILE; nada gravado', async () => {
    const a = await adminDoHub('val');
    const alvo = await pessoa('val-alvo');
    const tk = await tokenDo(a.email);
    const put = (corpo: unknown) =>
      chamar('put', `/pessoas/${alvo.publicId}/sistemas`, tk, corpo);

    expect((await put({ conceder: ['nps'] }).expect(400)).body.code).toBe(
      'NPS_PROFILE_REQUIRED',
    );
    for (const nps of [
      { papel: 'dono', unidade: 'tout' },
      { papel: 'gerente' },
      { papel: 'gerente', unidade: null },
      { papel: 'recepcao', unidade: 'tout-teste' },
      { papel: 'gerente', unidade: 'TOUT' },
      { papel: 'admin', unidade: 'tout' },
      { papel: 'gerente', unidade: 'tout', unidades: ['tout'] },
      'gerente',
      ['gerente', 'tout'],
    ]) {
      const r = await put({ conceder: ['nps'], nps }).expect(400);
      expect(r.body.code).toBe('INVALID_NPS_PROFILE');
    }
    expect(await acessoNps(alvo.id)).toBeNull();
    expect(await auditoria(alvo.id)).toEqual([]);
  });

  it('perfil do NPS sem o NPS ligado → 409 NPS_NOT_GRANTED (nada gravado)', async () => {
    const a = await adminDoHub('sem');
    const alvo = await pessoa('sem-alvo');
    const r = await chamar(
      'put',
      `/pessoas/${alvo.publicId}/sistemas`,
      await tokenDo(a.email),
      { conceder: ['rm'], nps: { papel: 'gerente', unidade: 'tout' } },
    ).expect(409);
    expect(r.body.code).toBe('NPS_NOT_GRANTED');
    expect(
      await db.systemAccess.count({
        where: { userId: alvo.id, systemKey: 'rm' },
      }),
    ).toBe(0);
  });

  // O 403 de quem NÃO é hub-admin (regra 'perfil', ADMIN/LHG) está na suíte 2g.
  it("'admin' do NPS dado por hub-admin → grava com unidade null", async () => {
    const a = await adminDoHub('adm');
    const alvo = await pessoa('adm-alvo');
    const r = await chamar(
      'put',
      `/pessoas/${alvo.publicId}/sistemas`,
      await tokenDo(a.email),
      { conceder: ['nps'], nps: { papel: 'admin' } },
    ).expect(200);
    expect(r.body.nps).toEqual({ papel: 'admin', unidade: null });
    expect((await acessoNps(alvo.id))?.config).toEqual({
      papel: 'admin',
      unidade: null,
    });
  });

  it('ligar o NPS com perfil → config gravada, auditoria (granted + config_changed antes null), SEM back-channel; ficha mostra perfilNps', async () => {
    const a = await adminDoHub('lig');
    const alvo = await pessoa('lig-alvo');
    const tk = await tokenDo(a.email);
    const r = await chamar('put', `/pessoas/${alvo.publicId}/sistemas`, tk, {
      conceder: ['nps'],
      nps: { papel: 'gerente', unidade: 'tout' },
    }).expect(200);
    expect(r.body).toMatchObject({
      sistemas: ['analytics', 'nps'],
      concedidos: ['nps'],
      nps: { papel: 'gerente', unidade: 'tout' },
    });
    expect((await acessoNps(alvo.id))?.config).toEqual({
      papel: 'gerente',
      unidade: 'tout',
    });
    expect(await auditoria(alvo.id)).toEqual([
      { action: 'access.granted', metadata: null, actorUserId: a.id },
      {
        action: 'access.config_changed',
        metadata: {
          antes: null,
          depois: { papel: 'gerente', unidade: 'tout' },
        },
        actorUserId: a.id,
      },
    ]);
    expect(await fila(alvo.publicId)).toEqual([]);

    const ficha = await chamar('get', `/pessoas/${alvo.publicId}`, tk).expect(
      200,
    );
    const nps = ficha.body.acessos.find((x: any) => x.sistema === 'nps');
    expect(nps.perfilNps).toEqual({ papel: 'gerente', unidade: 'tout' });
    const analytics = ficha.body.acessos.find(
      (x: any) => x.sistema === 'analytics',
    );
    expect(analytics).not.toHaveProperty('perfilNps');

    const hist = await chamar(
      'get',
      `/pessoas/${alvo.publicId}/historico`,
      tk,
    ).expect(200);
    const ev = hist.body.eventos.find(
      (e: any) => e.acao === 'access.config_changed',
    );
    expect(ev.detalhes).toEqual({
      antes: null,
      depois: { papel: 'gerente', unidade: 'tout' },
    });
  });

  it('claim "nps" (v1) SÓ no id_token e no userinfo do cliente nps; hub e outros clientes nunca a recebem', async () => {
    const u = await pessoa('claim', [
      { systemKey: 'analytics' },
      { systemKey: 'nps', config: { papel: 'recepcao', unidade: 'lush-lapa' } },
    ]);
    const pote = new Pote();
    const nps = await f.entrar(pote, 'nps', u.email, SENHA);
    expect(idToken(nps.tokens)).toMatchObject({
      sub: u.publicId,
      nps: { v: 1, papel: 'recepcao', unidade: 'lush-lapa' },
    });
    const ui = await request(srv)
      .get('/oidc/me')
      .set('Authorization', `Bearer ${nps.tokens.access_token}`)
      .expect(200);
    expect(ui.body.nps).toEqual({
      v: 1,
      papel: 'recepcao',
      unidade: 'lush-lapa',
    });

    const hub = await f.entrar(pote, 'hub', u.email, SENHA);
    const teste = await f.entrar(pote, 'teste', u.email, SENHA);
    for (const t of [hub.tokens, teste.tokens]) {
      expect(idToken(t)).not.toHaveProperty('nps');
      expect(JSON.stringify(idToken(t))).not.toContain('recepcao');
    }
    const uiHub = await request(srv)
      .get('/oidc/me')
      .set('Authorization', `Bearer ${hub.tokens.access_token}`)
      .expect(200);
    expect(uiHub.body).not.toHaveProperty('nps');
  });

  it('sem perfil no HUB (flag antiga) ou perfil fora do formato → claim AUSENTE (nunca nps: null); login continua', async () => {
    const semPerfil = await pessoa('sem-perfil', [{ systemKey: 'nps' }]);
    const torto = await pessoa('torto', [
      { systemKey: 'nps', config: { papel: 'dono', unidade: 'tout' } },
    ]);
    for (const u of [semPerfil, torto]) {
      const r = await f.entrar(new Pote(), 'nps', u.email, SENHA);
      expect(r.tokens.id_token).toBeTruthy();
      expect(idToken(r.tokens)).not.toHaveProperty('nps');
    }
  });

  it('TROCAR papel/unidade de quem já tem o NPS → auditoria antes/depois + back-channel SÓ para o nps; refresh do nps cai, o do hub continua; o próximo login traz a claim nova', async () => {
    const a = await adminDoHub('troca');
    const u = await pessoa('troca-alvo', [
      { systemKey: 'analytics' },
      { systemKey: 'nps', config: { papel: 'gerente', unidade: 'tout' } },
    ]);
    const pote = new Pote();
    const hub = await f.entrar(pote, 'hub', u.email, SENHA);
    const nps = await f.entrar(pote, 'nps', u.email, SENHA);
    expect(idToken(nps.tokens).nps.unidade).toBe('tout');

    const tk = await tokenDo(a.email);
    await chamar('put', `/pessoas/${u.publicId}/sistemas`, tk, {
      nps: { papel: 'recepcao', unidade: 'altana' },
    }).expect(200);

    expect(await auditoria(u.id)).toEqual([
      {
        action: 'access.config_changed',
        metadata: {
          antes: { papel: 'gerente', unidade: 'tout' },
          depois: { papel: 'recepcao', unidade: 'altana' },
        },
        actorUserId: a.id,
      },
    ]);
    expect((await fila(u.publicId)).map((o) => [o.clientId, o.event])).toEqual([
      ['nps', 'access_changed'],
    ]);
    expect((await f.refresh('nps', nps.tokens.refresh_token)).body.error).toBe(
      'invalid_grant',
    );
    expect((await f.refresh('hub', hub.tokens.refresh_token)).status).toBe(200);

    const de_novo = await f.entrar(pote, 'nps', u.email, SENHA);
    expect(idToken(de_novo.tokens).nps).toEqual({
      v: 1,
      papel: 'recepcao',
      unidade: 'altana',
    });

    // O MESMO perfil de novo: nada muda (sem auditoria nem aviso).
    await chamar('put', `/pessoas/${u.publicId}/sistemas`, tk, {
      nps: { papel: 'recepcao', unidade: 'altana' },
    }).expect(200);
    expect(await auditoria(u.id)).toHaveLength(1);
    expect(await fila(u.publicId)).toHaveLength(1);
  });

  it('REVOGAR a flag nps → back-channel flag_revoked para o nps; o perfil some da claim (sem flag, sem claim)', async () => {
    const a = await adminDoHub('rev');
    const u = await pessoa('rev-alvo', [
      { systemKey: 'analytics' },
      { systemKey: 'nps', config: { papel: 'gerente', unidade: 'tout' } },
    ]);
    const pote = new Pote();
    const nps = await f.entrar(pote, 'nps', u.email, SENHA);
    await chamar(
      'put',
      `/pessoas/${u.publicId}/sistemas`,
      await tokenDo(a.email),
      {
        revogar: ['nps'],
      },
    ).expect(200);
    expect((await fila(u.publicId)).map((o) => [o.clientId, o.event])).toEqual([
      ['nps', 'flag_revoked'],
    ]);
    expect((await f.refresh('nps', nps.tokens.refresh_token)).body.error).toBe(
      'invalid_grant',
    );
    const de_novo = await f.entrar(new Pote(), 'nps', u.email, SENHA);
    expect(de_novo.tokens).toBeNull();
  });

  it('CONVITE com o NPS: exige o perfil; guarda no convite; o aceite grava o perfil no acesso e a claim sai no 1º login', async () => {
    const a = await adminDoHub('conv');
    const tk = await tokenDo(a.email);
    const email = `convidada-${++n}@example.invalid`;
    const base = { email, sistemas: ['nps'], validade: '7' };

    expect(
      (await chamar('post', '/convites', tk, base).expect(400)).body.code,
    ).toBe('NPS_PROFILE_REQUIRED');
    expect(
      (
        await chamar('post', '/convites', tk, {
          ...base,
          nps: { papel: 'gerente', unidade: 'nao-existe' },
        }).expect(400)
      ).body.code,
    ).toBe('INVALID_NPS_PROFILE');
    expect(
      (
        await chamar('post', '/convites', tk, {
          ...base,
          sistemas: ['rm'],
          nps: { papel: 'gerente', unidade: 'tout' },
        }).expect(400)
      ).body.code,
    ).toBe('NPS_NOT_GRANTED');

    const c = await chamar('post', '/convites', tk, {
      ...base,
      nps: { papel: 'gerente', unidade: 'andar-de-cima' },
    }).expect(201);
    expect(c.body.convite.nps).toEqual({
      papel: 'gerente',
      unidade: 'andar-de-cima',
    });
    const lista = await chamar('get', '/convites', tk).expect(200);
    expect(
      lista.body.convites.find((x: any) => x.id === c.body.convite.id).nps,
    ).toEqual({
      papel: 'gerente',
      unidade: 'andar-de-cima',
    });

    const token = String(c.body.link).split('#')[1];
    await request(srv)
      .post('/oidc/convite/senha')
      .type('form')
      .send({ token, senha: SENHA, confirmacao: SENHA })
      .expect(303);
    const nova = await db.user.findUniqueOrThrow({ where: { email } });
    expect((await acessoNps(nova.id))?.config).toEqual({
      papel: 'gerente',
      unidade: 'andar-de-cima',
    });
    const [granted] = await auditoria(nova.id);
    expect(granted).toMatchObject({
      action: 'access.granted',
      metadata: {
        invitationId: c.body.convite.id,
        depois: { papel: 'gerente', unidade: 'andar-de-cima' },
      },
    });
    const login = await f.entrar(new Pote(), 'nps', email, SENHA);
    expect(idToken(login.tokens).nps).toEqual({
      v: 1,
      papel: 'gerente',
      unidade: 'andar-de-cima',
    });
  });
});
