// Gestão de usuários pela API do Analytics (/api/users) com HUB_ADMIN_REGRA=flag:
// além de ADMIN/LHG, exige a permissão 'hub-admin' (a MESMA regra do painel do
// HUB). Rotas comuns (/api/me) não mudam. Banco descartável, dados fictícios.
import {
  ExecutionContext,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import * as cookieParser from 'cookie-parser';
import * as request from 'supertest';
import { AccessService } from '../access/access.service';
import { LoginLockService } from '../access/login-lock.service';
import { AuthController } from '../auth/auth.controller';
import { AuthService } from '../auth/auth.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { MSG_HUB_ADMIN } from '../auth/guards/hub-admin.guard';
import { OidcLogoutService } from '../oidc/oidc-logout.service';
import { PrismaService } from '../prisma/prisma.service';
import { UsersController } from '../users/users.controller';
import { UsersService } from '../users/users.service';
import { apagarSchema, migrar, novoSchema } from './db-helpers';

const HASH = bcrypt.hashSync('senha-de-teste-123', 4);

describe('API de usuários do Analytics exige hub-admin (HUB_ADMIN_REGRA=flag)', () => {
  let url: string;
  let app: INestApplication;
  let db: PrismaService['prismaOnline'];
  let n = 0;

  beforeAll(async () => {
    url = novoSchema('thubapi');
    expect(migrar(url).ok).toBe(true);
    process.env.SUPABASE_URL_USERS = url;
    const jwtSimulado = {
      canActivate: (ctx: ExecutionContext) => {
        const req = ctx.switchToHttp().getRequest();
        const h = req.headers['x-test-user'];
        if (h) req.user = JSON.parse(h);
        return true;
      },
    };
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              JWT_SECRET: 'segredo-de-teste-local',
              HUB_ADMIN_REGRA: 'flag',
            }),
          ],
        }),
        JwtModule.register({ secret: 'segredo-de-teste-local' }),
      ],
      controllers: [AuthController, UsersController],
      providers: [
        AuthService,
        AccessService,
        LoginLockService,
        OidcLogoutService,
        UsersService,
        PrismaService,
        { provide: APP_GUARD, useValue: jwtSimulado },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(jwtSimulado)
      .compile();
    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    db = moduleRef.get(PrismaService).prismaOnline;
  });

  afterAll(async () => {
    await app?.close();
    await apagarSchema(url);
  });

  async function pessoa(role: string, unit: string, systems: string[]) {
    const u = await db.user.create({
      data: {
        email: `hubapi-${++n}@example.invalid`,
        cpf: `93${String(n).padStart(9, '0')}`,
        password: HASH,
        name: 'Pessoa Fictícia',
        role: role as any,
        unit: unit as any,
      },
    });
    for (const systemKey of systems)
      await db.systemAccess.create({ data: { userId: u.id, systemKey } });
    return { id: u.id, email: u.email, role, unit, name: 'Pessoa Fictícia' };
  }
  const como = (r: request.Test, quem: object) =>
    r.set('x-test-user', JSON.stringify(quem));
  const http = () => request(app.getHttpServer());

  it('ADMIN/LHG SEM hub-admin → 403 com a mensagem clara, em listar e alterar', async () => {
    const adm = await pessoa('ADMIN', 'LHG', ['analytics']);
    const alvo = await pessoa('GERENTE_GERAL', 'TOUT', ['analytics']);
    const r = await como(http().get('/api/users'), adm);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({
      statusCode: 403,
      message: MSG_HUB_ADMIN,
      code: 'HUB_ADMIN_REQUIRED',
    });
    const p = await como(
      http().patch(`/api/users/${alvo.id}`).send({ role: 'ADMIN' }),
      adm,
    );
    expect(p.status).toBe(403);
    // Nada mudou no alvo.
    expect((await db.user.findUnique({ where: { id: alvo.id } }))!.role).toBe(
      'GERENTE_GERAL',
    );
  });

  it('ADMIN/LHG COM hub-admin → passa (lista usuários)', async () => {
    const adm = await pessoa('ADMIN', 'LHG', ['analytics', 'hub-admin']);
    const r = await como(http().get('/api/users'), adm);
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
  });

  it('hub-admin REVOGADO → volta a 403', async () => {
    const adm = await pessoa('ADMIN', 'LHG', ['analytics', 'hub-admin']);
    await db.systemAccess.updateMany({
      where: { userId: adm.id, systemKey: 'hub-admin' },
      data: { revokedAt: new Date() },
    });
    expect((await como(http().get('/api/users'), adm)).status).toBe(403);
  });

  it('não-admin (mesmo com hub-admin) → 403 pelo perfil, como antes', async () => {
    const g = await pessoa('GERENTE_GERAL', 'LHG', ['analytics', 'hub-admin']);
    expect((await como(http().get('/api/users'), g)).status).toBe(403);
  });

  it('rota comum /api/me NÃO é bloqueada para ADMIN/LHG sem hub-admin', async () => {
    const adm = await pessoa('ADMIN', 'LHG', ['analytics']);
    const r = await como(http().get('/api/me'), adm);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: adm.id, role: 'ADMIN', unit: 'LHG' });
  });
});
