import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HUB_ADMIN, lerRegraDoAdmin } from '../../access/permissoes';
import { PrismaService } from '../../prisma/prisma.service';

export const MSG_HUB_ADMIN =
  'Somente administradores do HUB podem gerenciar usuários';

/**
 * Gestão de usuários e convites pela API do Analytics (/api/users,
 * /api/invitations): a MESMA regra do painel admin do HUB (HUB_ADMIN_REGRA).
 * - 'flag': além de ADMIN/LHG (RolesGuard + UnitsGuard), exige a permissão
 *   'hub-admin' ativa (o mesmo critério de oidc-hub-admin.ts);
 * - 'perfil' (padrão): ADMIN/LHG basta, como antes.
 * Conferido no banco a cada pedido (o JWT não carrega a permissão, e ela pode
 * ser tirada a qualquer momento). Vem DEPOIS de JwtAuthGuard/RolesGuard/UnitsGuard.
 */
@Injectable()
export class HubAdminGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const regra = lerRegraDoAdmin(this.config.get<string>('HUB_ADMIN_REGRA'));
    if (regra !== 'flag') return true;

    const userId = context.switchToHttp().getRequest().user?.id;
    const tem =
      typeof userId === 'number' &&
      (await this.prisma.prismaOnline.systemAccess.count({
        where: {
          userId,
          systemKey: HUB_ADMIN,
          revokedAt: null,
          system: { active: true },
        },
      })) > 0;
    if (tem) return true;

    throw new ForbiddenException({
      statusCode: 403,
      error: 'Forbidden',
      message: MSG_HUB_ADMIN,
      code: 'HUB_ADMIN_REQUIRED',
    });
  }
}
