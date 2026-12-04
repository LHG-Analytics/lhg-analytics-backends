import { envioPorConvite } from './oidc-hub-admin';

const ev = (at: string, action: string, metadata: unknown) => ({
  at: new Date(at),
  action,
  metadata,
});

describe('estado do e-mail de cada convite (auditoria)', () => {
  it('vale o ÚLTIMO envio de cada convite (eventos em ordem decrescente)', () => {
    const m = envioPorConvite([
      ev('2026-12-04T12:00:00Z', 'invite.email_sent', { invitationId: 1 }),
      ev('2026-12-04T11:00:00Z', 'invite.email_failed', {
        invitationId: 1,
        reason: 'FALHA_ENVIO',
      }),
      ev('2026-12-04T10:00:00Z', 'invite.email_failed', {
        invitationId: 2,
        reason: 'NAO_CONFIGURADO',
      }),
    ]);
    expect(m.get(1)).toEqual({
      estado: 'enviado',
      em: '2026-12-04T12:00:00.000Z',
    });
    expect(m.get(2)).toEqual({
      estado: 'falhou',
      em: '2026-12-04T10:00:00.000Z',
      erro: 'NAO_CONFIGURADO',
    });
    expect(m.has(3)).toBe(false);
  });

  it('ignora metadata sem invitationId numérico e não copia outros campos', () => {
    const m = envioPorConvite([
      ev('2026-12-04T12:00:00Z', 'invite.email_sent', null),
      ev('2026-12-04T12:00:00Z', 'invite.email_sent', { invitationId: '7' }),
      ev('2026-12-04T12:00:00Z', 'invite.email_failed', {
        invitationId: 8,
        reason: 5,
        email: 'x@y.z',
      }),
    ]);
    expect([...m.keys()]).toEqual([8]);
    expect(m.get(8)).toEqual({
      estado: 'falhou',
      em: '2026-12-04T12:00:00.000Z',
    });
  });
});
