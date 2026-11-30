import { criarDespachante } from './oidc-despachante';
import { OidcLogoutService } from './oidc-logout.service';

const esperar = () => new Promise((r) => setTimeout(r, 0));

describe('envio imediato do aviso de logout (back-channel)', () => {
  it('a passada roda na hora em que é pedida', async () => {
    const rodar = jest.fn().mockResolvedValue(1);
    criarDespachante(rodar, jest.fn())();
    await esperar();
    expect(rodar).toHaveBeenCalledTimes(1);
  });

  it('nunca roda duas passadas juntas; um pedido no meio vira UMA passada a mais', async () => {
    let soltar!: () => void;
    let ativas = 0;
    let maxAtivas = 0;
    const rodar = jest.fn(async () => {
      ativas++;
      maxAtivas = Math.max(maxAtivas, ativas);
      if (rodar.mock.calls.length === 1)
        await new Promise<void>((r) => (soltar = r));
      ativas--;
    });
    const passada = criarDespachante(rodar, jest.fn());
    passada();
    await esperar();
    passada();
    passada();
    passada();
    soltar();
    for (let i = 0; i < 5; i++) await esperar();
    expect(rodar).toHaveBeenCalledTimes(2);
    expect(maxAtivas).toBe(1);
  });

  it('erro na passada vai para o alerta e não trava as próximas', async () => {
    const aoFalhar = jest.fn();
    const rodar = jest
      .fn()
      .mockRejectedValueOnce(new Error('x'))
      .mockResolvedValue(0);
    const passada = criarDespachante(rodar, aoFalhar);
    passada();
    for (let i = 0; i < 3; i++) await esperar();
    passada();
    for (let i = 0; i < 3; i++) await esperar();
    expect(aoFalhar).toHaveBeenCalledTimes(1);
    expect(rodar).toHaveBeenCalledTimes(2);
  });

  describe('OidcLogoutService.enfileirar', () => {
    const criar = (comUri: string[]) => {
      const createMany = jest.fn().mockResolvedValue({ count: 1 });
      const prisma = {
        prismaOnline: {
          oidcClient: {
            findMany: jest.fn(async () =>
              comUri.map((clientId) => ({ clientId })),
            ),
          },
          outbox: { createMany },
        },
      };
      return { s: new OidcLogoutService(prisma as never), createMany };
    };

    it('grava o aviso e dispara o envio na hora', async () => {
      const { s, createMany } = criar(['crm']);
      const envio = jest.fn();
      s.definirEnvioImediato(envio);
      await s.enfileirar('logout', [{ clientId: 'crm', sub: 'x', sid: 's1' }]);
      expect(createMany).toHaveBeenCalledTimes(1);
      expect(envio).toHaveBeenCalledTimes(1);
    });

    it('sem nenhum aviso a gravar (cliente sem URI), não dispara', async () => {
      const { s, createMany } = criar([]);
      const envio = jest.fn();
      s.definirEnvioImediato(envio);
      await s.enfileirar('logout', [{ clientId: 'crm', sub: 'x', sid: 's1' }]);
      expect(createMany).not.toHaveBeenCalled();
      expect(envio).not.toHaveBeenCalled();
    });

    it('se o disparo falhar, o aviso continua gravado (o intervalo envia)', async () => {
      const { s, createMany } = criar(['crm']);
      s.definirEnvioImediato(() => {
        throw new Error('x');
      });
      await expect(
        s.enfileirar('logout', [{ clientId: 'crm', sub: 'x', sid: null }]),
      ).resolves.toBe(1);
      expect(createMany).toHaveBeenCalledTimes(1);
    });
  });
});
