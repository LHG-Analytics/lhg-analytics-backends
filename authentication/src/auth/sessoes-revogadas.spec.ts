import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  chaveInterna,
  chaveInternaConfere,
  limparRevogacoes,
  registrarRevogacao,
  sessaoRevogada,
} from './sessoes-revogadas';
import { JwtStrategy } from './strategies/jwt.strategy';

describe('sessões revogadas a partir de X', () => {
  const REV_MS = 1_800_000_000_500; // revogação no meio de um segundo
  const REV_S = Math.floor(REV_MS / 1000);

  beforeEach(() => limparRevogacoes());

  it('token emitido antes da revogação cai; no mesmo segundo ou depois, vale', () => {
    registrarRevogacao(7, REV_MS);
    expect(sessaoRevogada(7, REV_S - 1)).toBe(true);
    expect(sessaoRevogada(7, REV_S)).toBe(false); // login no mesmo segundo do Sair
    expect(sessaoRevogada(7, REV_S + 60)).toBe(false);
  });

  it('outra pessoa, sem iat ou sem revogação: não recusa', () => {
    registrarRevogacao(7, REV_MS);
    expect(sessaoRevogada(8, REV_S - 100)).toBe(false);
    expect(sessaoRevogada(7, undefined)).toBe(false);
    expect(sessaoRevogada(undefined, REV_S - 100)).toBe(false);
  });

  it('a revogação só avança (uma leitura atrasada não volta no tempo)', () => {
    registrarRevogacao(7, REV_MS);
    registrarRevogacao(7, REV_MS - 3_600_000);
    expect(sessaoRevogada(7, REV_S - 1)).toBe(true);
  });

  it('credencial do endpoint interno: derivada do JWT_SECRET, comparação segura', () => {
    const c = chaveInterna('segredo-de-teste');
    expect(c).toMatch(/^[0-9a-f]{64}$/);
    expect(c).not.toContain('segredo-de-teste');
    expect(chaveInternaConfere(c, 'segredo-de-teste')).toBe(true);
    expect(chaveInternaConfere(c, 'outro-segredo')).toBe(false);
    expect(chaveInternaConfere('x', 'segredo-de-teste')).toBe(false);
    expect(chaveInternaConfere(undefined, 'segredo-de-teste')).toBe(false);
    expect(chaveInternaConfere(c, undefined)).toBe(false);
  });

  it('JwtStrategy: token anterior à revogação → 401 "Sessão encerrada"', async () => {
    const s = new JwtStrategy({
      get: () => 'segredo-de-teste',
    } as unknown as ConfigService);
    const base = {
      id: 7,
      email: 'p@example.invalid',
      name: 'P',
      unit: 'LHG' as const,
      role: 'ADMIN' as const,
    };
    registrarRevogacao(7, REV_MS);
    await expect(s.validate({ ...base, iat: REV_S - 1 })).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(s.validate({ ...base, iat: REV_S })).resolves.toMatchObject({
      id: 7,
    });
  });
});
