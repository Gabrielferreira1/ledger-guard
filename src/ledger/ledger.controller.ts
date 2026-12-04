import {
  BadRequestException,
  Body,
  Controller,
  DefaultValuePipe,
  Get,
  Headers,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { Response } from 'express';
import { CreateAccountDto, IDEMPOTENCY_KEY_PATTERN, ReversalDto, TransferDto } from './ledger.dto';
import { LedgerService, WriteResult } from './ledger.service';

@Controller()
export class LedgerController {
  constructor(private readonly ledger: LedgerService) {}

  @Get('health')
  health() {
    return { status: 'ok' };
  }

  @Post('accounts')
  createAccount(@Body() dto: CreateAccountDto) {
    return this.ledger.createAccount(dto);
  }

  @Get('accounts/:id')
  getAccount(@Param('id', ParseUUIDPipe) id: string) {
    return this.ledger.getAccount(id);
  }

  @Get('accounts/:id/entries')
  listEntries(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
  ) {
    return this.ledger.listEntries(id, limit);
  }

  @Post('transfers')
  async transfer(
    @Headers('idempotency-key') key: string | undefined,
    @Body() dto: TransferDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.ledger.transfer({
      idempotencyKey: requireKey(key),
      fromAccountId: dto.fromAccountId,
      toAccountId: dto.toAccountId,
      amount: BigInt(dto.amount),
      currency: dto.currency,
      description: dto.description,
    });
    return respond(res, result);
  }

  @Post('transfers/:id/reversal')
  async reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() dto: ReversalDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.ledger.reverse(id, requireKey(key), dto.description);
    return respond(res, result);
  }
}

function requireKey(key: string | undefined): string {
  if (!key || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new BadRequestException('Idempotency-Key header is required (8-128 chars: letters, digits, _ . : -)');
  }
  return key;
}

/** 201 for a new transaction, 200 + Idempotent-Replayed for a repeated request. */
function respond(res: Response, result: WriteResult) {
  res.status(result.replayed ? HttpStatus.OK : HttpStatus.CREATED);
  res.setHeader('Idempotent-Replayed', String(result.replayed));
  return result.transaction;
}
