/**
 * API servidor-a-servidor do NPS LHG (HMAC, sem JWT de usuário).
 * - Endpoint A: GET /nps/v1/estadia — há locação ativa (ou finalizada há pouco)
 *   nesta suíte, ou na suíte ATUAL da cadeia (raiz)? Usado pelo QR exclusivo.
 * - Endpoint B: GET /nps/v1/checkouts — check-outs FINALIZADA desde a marca
 *   d'água. Usado pelo job do WhatsApp e pela reconciliação.
 * - Endpoint C: GET /nps/v1/contato — o celular do hóspede, SÓ para a chave do
 *   Chat LHG (escopo 'contato'). O número nunca vai para o log.
 * - Endpoint D: POST /nps/v1/confirmar-cpf — os 3 primeiros dígitos de um CPF
 *   da estadia (titular ou acompanhante) batem? Conferido NO BANCO. Quando bate,
 *   diz QUEM sem dado pessoal: pessoa_ref (opaco, estável na estadia), papel
 *   (titular | acompanhante) e ambiguo (2+ pessoas com o prefixo → ref e papel
 *   null). O prefixo nunca vai para o log. NPS_CPF_MAX_ERROS erros (padrão 15) bloqueiam a raiz por
 *   NPS_CPF_BLOQUEIO_S (padrão 4h).
 * - Endpoint C com finalidade=retorno_avaliacao: o botão "Falar no Chat LHG"
 *   do painel; 30 dias, X-LHG-Ator obrigatório e assinado, 10/min por chave.
 * - Endpoint E: GET /nps/v1/suites — suítes ativas com a categoria (cache 1h).
 * - Endpoint F: GET /nps/v1/hospede — nomes da estadia, SÓ para a chave de
 *   escopo 'nps_pessoal' (painel interno), com X-LHG-Ator. O nome nunca vai
 *   para o log.
 * - Endpoint G: POST /nps/v1/recentes — check-outs dos últimos minutos cuja
 *   estadia tem um CPF começando pelos 3 dígitos (a regra do D, no banco), para
 *   quem não leu o QR. Até 10 itens, sem nome e sem CPF; 20/min por unidade.
 *   Cada item traz pessoa_ref, papel e ambiguo (a mesma regra do D).
 * - Endpoint H: GET /nps/v1/titular — id_cliente e doc_hash do TITULAR da
 *   locação (a regra do raw.pessoas_estadia), SÓ para a chave do LHG CRM
 *   (escopo 'titular'), para o convite sair 15 min depois do check-out sem
 *   esperar a carga da madrugada. Mesma janela de 72h do C. O doc_hash é o de
 *   raw.clientes (CRM_DOC_HMAC_KEYS); o documento nunca sai em claro nem vai
 *   para o log, e o hash também não vai para o log.
 * - O A também traz pessoas: quantas pessoas da estadia têm CPF aceito.
 * A, B, D, E e G não devolvem dados pessoais.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { EscopoDaRota, NpsHmacGuard } from './nps-hmac.guard';
import {
  lerConsultaCheckouts,
  lerConsultaConfirmarCpf,
  lerConsultaContato,
  lerConsultaEstadia,
  lerConsultaHospede,
  lerConsultaRecentes,
  lerConsultaSuites,
  lerConsultaTitular,
} from './nps-estadia';
import { NpsTentativasService } from './nps-tentativas.service';
import {
  NpsService,
  PapelHospede,
  RespostaCheckouts,
  RespostaEstadia,
  RespostaRecentes,
  RespostaSuites,
  ResultadoConfirmarCpf,
} from './nps.service';

/** Variante do C (retorno_avaliacao): no máximo 10 pedidos por minuto por chave. */
export const CONTATO_RETORNO_POR_MIN = 10;
/** Endpoint G: no máximo 20 pedidos por minuto por UNIDADE (Redis, ou Map). */
export const RECENTES_POR_MIN_UNIDADE = 20;

@ApiExcludeController()
@Controller('nps/v1')
@UseGuards(NpsHmacGuard)
@Throttle({ default: { limit: 120, ttl: 60000 } })
export class NpsController {
  private readonly logger = new Logger('Nps');
  private retornoUsos = new Map<string, number[]>();

  constructor(
    private readonly nps: NpsService,
    private readonly tentativas: NpsTentativasService,
  ) {}

  /** Limite próprio da variante do C (o @Throttle vale para a rota inteira). */
  private limitarRetorno(keyId: string) {
    const agora = Date.now();
    const usos = (this.retornoUsos.get(keyId) ?? []).filter((t) => t > agora - 60_000);
    if (usos.length >= CONTATO_RETORNO_POR_MIN) {
      throw new HttpException('Muitas requisições', HttpStatus.TOO_MANY_REQUESTS);
    }
    usos.push(agora);
    this.retornoUsos.set(keyId, usos);
  }

  /** Rotas com ator obrigatório (ele já chegou validado e ASSINADO pelo guard). */
  private exigirAtor(req: any): string {
    if (!req.npsAtor) throw new BadRequestException('X-LHG-Ator obrigatório');
    return req.npsAtor;
  }

  /** Erro do banco → 503 (o TenantPoolService já registra o erro). */
  private async banco<T>(f: () => Promise<T>): Promise<T> {
    try {
      return await f();
    } catch {
      throw new ServiceUnavailableException('indisponível');
    }
  }

  @Get('estadia')
  async estadia(@Query() q: Record<string, unknown>, @Req() req: any): Promise<RespostaEstadia> {
    const lido = lerConsultaEstadia(q, Date.now());
    if (!lido.ok) throw new BadRequestException(lido.erro);
    const { consulta } = lido;
    const t0 = Date.now();
    const r = await this.banco(() => this.nps.estadia(consulta));
    // Auditoria sem dados pessoais (não há nenhum nesta rota).
    const alvo = consulta.raiz !== null ? `raiz=${consulta.raiz}` : `suite=${consulta.suite}`;
    this.logger.log(
      `nps.estadia key=${req.npsKeyId} unidade=${consulta.tenant.slug} ${alvo} ` +
        `estado=${r?.estado ?? 'nao_encontrada'} pessoas=${r?.pessoas ?? 0} ${Date.now() - t0}ms`,
    );
    if (!r) throw new NotFoundException(consulta.raiz !== null ? 'raiz desconhecida' : 'suite desconhecida');
    return r;
  }

  @Get('checkouts')
  async checkouts(@Query() q: Record<string, unknown>, @Req() req: any): Promise<RespostaCheckouts> {
    const lido = lerConsultaCheckouts(q, Date.now());
    if (!lido.ok) throw new BadRequestException(lido.erro);
    const { consulta } = lido;
    const t0 = Date.now();
    const r = await this.banco(() => this.nps.checkouts(consulta));
    this.logger.log(
      `nps.checkouts key=${req.npsKeyId} unidade=${consulta.tenant.slug} itens=${r.itens.length} ` +
        `proximo=${r.proximo ? 'sim' : 'nao'} ${Date.now() - t0}ms`,
    );
    return r;
  }

  @Get('contato')
  @EscopoDaRota('contato')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Header('Cache-Control', 'no-store')
  async contato(
    @Query() q: Record<string, unknown>,
    @Req() req: any,
  ): Promise<{ celular: string; origem_reserva: string }> {
    const lido = lerConsultaContato(q, Date.now());
    if (!lido.ok) throw new BadRequestException(lido.erro);
    const { consulta } = lido;
    // Variante do painel: ator obrigatório e limite próprio, antes do banco.
    const ator = consulta.finalidade ? this.exigirAtor(req) : null;
    if (consulta.finalidade) this.limitarRetorno(req.npsKeyId);
    const r = await this.banco(() => this.nps.contato(consulta));
    // Auditoria SEM o número: chave, unidade, locação, finalidade, ator e resultado.
    this.logger.log(
      `nps.contato key=${req.npsKeyId} unidade=${consulta.tenant.slug} locacao=${consulta.locacao} ` +
        (consulta.finalidade ? `finalidade=${consulta.finalidade} ator=${ator} ` : '') +
        `resultado=${r.ok ? 'entregue' : r.motivo}`,
    );
    if (!r.ok) throw new NotFoundException({ motivo: r.motivo });
    return { celular: r.celular, origem_reserva: r.origem_reserva };
  }

  @Post('confirmar-cpf')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Header('Cache-Control', 'no-store')
  async confirmarCpf(@Body() corpo: unknown, @Req() req: any): Promise<ResultadoConfirmarCpf> {
    const lido = lerConsultaConfirmarCpf(corpo, Date.now());
    if (!lido.ok) throw new BadRequestException(lido.erro);
    const { consulta } = lido;
    const r = await this.banco(() => this.nps.confirmarCpf(consulta));
    // Auditoria SEM o prefixo: chave, unidade, raiz e resultado.
    const resultado = r.ok
      ? `confere papel=${r.papel ?? '-'} ambiguo=${r.ambiguo ? 'sim' : 'nao'}`
      : 'bloqueado' in r
        ? 'bloqueado'
        : 'sem_cpf' in r
          ? 'sem_cpf'
          : 'sem_estadia' in r
            ? 'sem_estadia'
            : `nao_confere restantes=${r.tentativas_restantes}`;
    this.logger.log(
      `nps.confirmar_cpf key=${req.npsKeyId} unidade=${consulta.estadia.tenant.slug} raiz=${consulta.estadia.raiz} resultado=${resultado}`,
    );
    if (!r.ok && 'sem_estadia' in r) throw new NotFoundException({ ok: false, motivo: 'sem_estadia' });
    return r;
  }

  @Post('recentes')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async recentes(@Body() corpo: unknown, @Req() req: any): Promise<RespostaRecentes> {
    const lido = lerConsultaRecentes(corpo, Date.now());
    if (!lido.ok) throw new BadRequestException(lido.erro);
    const { consulta } = lido;
    const slug = consulta.tenant.slug;
    // Cota por UNIDADE, antes do banco (o @Throttle é por IP).
    const cota = await this.tentativas.usarCota(`recentes:${slug}`, RECENTES_POR_MIN_UNIDADE, 60);
    if (!cota.permitido) {
      this.logger.warn(`nps.recentes key=${req.npsKeyId} unidade=${slug} resultado=cota_esgotada`);
      throw new HttpException({ motivo: 'cota_unidade', retry_after: cota.retryAfter }, HttpStatus.TOO_MANY_REQUESTS);
    }
    const t0 = Date.now();
    const r = await this.banco(() => this.nps.recentes(consulta));
    // Auditoria SEM o prefixo: chave, unidade, janela e quantos itens.
    this.logger.log(
      `nps.recentes key=${req.npsKeyId} unidade=${slug} minutos=${consulta.minutos} ` +
        `itens=${r.itens.length} ${Date.now() - t0}ms`,
    );
    return r;
  }

  @Get('suites')
  async suites(@Query() q: Record<string, unknown>, @Req() req: any): Promise<RespostaSuites> {
    const lido = lerConsultaSuites(q);
    if (!lido.ok) throw new BadRequestException(lido.erro);
    const { tenant } = lido.consulta;
    const r = await this.banco(() => this.nps.suites(tenant));
    this.logger.log(
      `nps.suites key=${req.npsKeyId} unidade=${tenant.slug} suites=${r.suites.length} cache=${r.cache ? 'sim' : 'nao'}`,
    );
    return { unidade: r.unidade, suites: r.suites };
  }

  @Get('hospede')
  @EscopoDaRota('nps_pessoal')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Header('Cache-Control', 'no-store')
  async hospede(
    @Query() q: Record<string, unknown>,
    @Req() req: any,
  ): Promise<{ unidade: string; raiz: string; pessoas: { nome: string; papel: PapelHospede }[] }> {
    const ator = this.exigirAtor(req);
    const lido = lerConsultaHospede(q, Date.now());
    if (!lido.ok) throw new BadRequestException(lido.erro);
    const { consulta } = lido;
    const r = await this.banco(() => this.nps.hospede(consulta));
    // Auditoria SEM o nome: chave, unidade, raiz, ator e resultado.
    this.logger.log(
      `nps.hospede key=${req.npsKeyId} unidade=${consulta.tenant.slug} raiz=${consulta.raiz} ator=${ator} ` +
        `resultado=${r.ok ? `entregue pessoas=${r.pessoas.length}` : r.motivo}`,
    );
    if (!r.ok) throw new NotFoundException({ motivo: r.motivo });
    return { unidade: consulta.tenant.slug, raiz: consulta.raiz, pessoas: r.pessoas };
  }

  @Get('titular')
  @EscopoDaRota('titular')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Header('Cache-Control', 'no-store')
  async titular(
    @Query() q: Record<string, unknown>,
    @Req() req: any,
  ): Promise<{ id_cliente: string; doc_hash: string | null }> {
    const lido = lerConsultaTitular(q, Date.now());
    if (!lido.ok) throw new BadRequestException(lido.erro);
    const { consulta } = lido;
    const r = await this.banco(() => this.nps.titular(consulta));
    // Auditoria SEM documento e SEM hash: chave, unidade, locação e resultado.
    this.logger.log(
      `nps.titular key=${req.npsKeyId} unidade=${consulta.tenant.slug} locacao=${consulta.locacao} ` +
        `resultado=${r.ok ? (r.doc_hash ? 'entregue' : 'sem_documento') : r.motivo}`,
    );
    if (!r.ok) {
      if (r.motivo === 'sem_chave') throw new ServiceUnavailableException('indisponível');
      throw new NotFoundException({ motivo: r.motivo });
    }
    return { id_cliente: r.id_cliente, doc_hash: r.doc_hash };
  }
}
