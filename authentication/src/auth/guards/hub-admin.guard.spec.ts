import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { HubAdminGuard, MSG_HUB_ADMIN } from './hub-admin.guard';

const ctx = (user: unknown) =>
  ({
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  }) as unknown as ExecutionContext;

const guard = (regra: string | undefined, contagem: number) => {
  const count = jest.fn().mockResolvedValue(contagem);
  const g = new HubAdminGuard(
    { prismaOnline: { systemAccess: { count } } } as any,
    { get: () => regra } as any,
  );
  return { g, count };
};

describe('HubAdminGuard (gestão de usuários pela API do Analytics)', () => {
  it("regra 'perfil' (ou ausente): passa sem consultar o banco (ADMIN/LHG basta, como antes)", async () => {
    for (const regra of [undefined, 'perfil', 'qualquer']) {
      const { g, count } = guard(regra, 0);
      await expect(g.canActivate(ctx({ id: 1 }))).resolves.toBe(true);
      expect(count).not.toHaveBeenCalled();
    }
  });

  it("regra 'flag': com hub-admin ativo passa; sem, 403 com a mensagem", async () => {
    const ok = guard('flag', 1);
    await expect(ok.g.canActivate(ctx({ id: 7 }))).resolves.toBe(true);
    expect(ok.count).toHaveBeenCalledWith({
      where: {
        userId: 7,
        systemKey: 'hub-admin',
        revokedAt: null,
        system: { active: true },
      },
    });
    const nao = guard('FLAG', 0);
    await expect(nao.g.canActivate(ctx({ id: 7 }))).rejects.toThrow(
      ForbiddenException,
    );
    await expect(nao.g.canActivate(ctx({ id: 7 }))).rejects.toThrow(
      MSG_HUB_ADMIN,
    );
  });

  it("regra 'flag' sem usuário no pedido: 403 sem consultar o banco", async () => {
    const { g, count } = guard('flag', 1);
    await expect(g.canActivate(ctx(undefined))).rejects.toThrow(
      ForbiddenException,
    );
    expect(count).not.toHaveBeenCalled();
  });
});
