/**
 * Guard das rotas /nps/*: HMAC servidor-a-servidor (ver nps-hmac.ts), no lugar
 * do JWT de usuário. Sem chave válida em NPS_HMAC_KEYS nem em NPS_HMAC_KEYS_EXTRA
 * o módulo fica DESLIGADO (404). Assinatura
 * recusada → o mesmo 401 genérico; chave de outro escopo → 403. O motivo vai só
 * para o log, sem valores.
 */
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { EscopoNps, lerChavesNpsDoAmbiente, verificarNps } from './nps-hmac';

const ESCOPO_KEY = 'npsEscopo';
/** Escopo exigido pela rota (padrão: 'nps'). */
export const EscopoDaRota = (escopo: EscopoNps) => SetMetadata(ESCOPO_KEY, escopo);

@Injectable()
export class NpsHmacGuard implements CanActivate {
  private readonly logger = new Logger('NpsHmac');

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    // Lido a cada uso: trocar a variável no Render vale no próximo deploy.
    // NPS_HMAC_KEYS + NPS_HMAC_KEYS_EXTRA (chaves novas sem tocar nas atuais).
    const { chaves } = lerChavesNpsDoAmbiente(process.env);
    const r = verificarNps({
      chaves,
      keyId: req.headers?.['x-lhg-key-id'],
      timestamp: req.headers?.['x-lhg-timestamp'],
      assinatura: req.headers?.['x-lhg-signature'],
      metodo: req.method,
      caminho: req.originalUrl ?? req.url,
      // Corpo BRUTO (main.ts: rawBody), byte a byte como chegou; GET → vazio.
      corpo: Buffer.isBuffer(req.rawBody) ? req.rawBody : '',
      // Ator assinado (5ª linha do texto canônico) quando o cabeçalho vem.
      ator: req.headers?.['x-lhg-ator'],
      agoraMs: Date.now(),
    });
    if (!r.ok && r.motivo === 'sem_config') throw new NotFoundException();
    const id = typeof req.headers?.['x-lhg-key-id'] === 'string' ? req.headers['x-lhg-key-id'] : '-';
    const idLog = /^[A-Za-z0-9_-]{1,32}$/.test(id) ? id : '?';
    if (!r.ok) {
      this.logger.warn(`nps.recusado motivo=${r.motivo} key=${idLog}`);
      throw new UnauthorizedException('Não autorizado');
    }
    const exigido =
      this.reflector.getAllAndOverride<EscopoNps>(ESCOPO_KEY, [context.getHandler(), context.getClass()]) ??
      'nps';
    if (r.escopo !== exigido) {
      this.logger.warn(`nps.recusado motivo=escopo key=${idLog} rota=${exigido}`);
      throw new ForbiddenException('Proibido');
    }
    req.npsKeyId = r.keyId;
    req.npsAtor = r.ator;
    return true;
  }
}
