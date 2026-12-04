import { ArgumentsHost, Catch, ExceptionFilter, HttpStatus } from '@nestjs/common';
import { Response } from 'express';

/** Business rule violations. Each one maps to a stable error code and HTTP status. */
export abstract class LedgerError extends Error {
  abstract readonly code: string;
  abstract readonly status: HttpStatus;
}

export class AccountNotFoundError extends LedgerError {
  readonly code = 'ACCOUNT_NOT_FOUND';
  readonly status = HttpStatus.NOT_FOUND;
  constructor(id: string) {
    super(`account ${id} not found`);
  }
}

export class TransactionNotFoundError extends LedgerError {
  readonly code = 'TRANSACTION_NOT_FOUND';
  readonly status = HttpStatus.NOT_FOUND;
  constructor(id: string) {
    super(`transaction ${id} not found`);
  }
}

export class InsufficientFundsError extends LedgerError {
  readonly code = 'INSUFFICIENT_FUNDS';
  readonly status = HttpStatus.UNPROCESSABLE_ENTITY;
  constructor(accountId: string, balance: bigint, requested: bigint) {
    super(`account ${accountId} has ${balance} available, ${requested} requested`);
  }
}

export class CurrencyMismatchError extends LedgerError {
  readonly code = 'CURRENCY_MISMATCH';
  readonly status = HttpStatus.UNPROCESSABLE_ENTITY;
  constructor(accountId: string, expected: string, got: string) {
    super(`account ${accountId} holds ${expected}, transfer is in ${got}`);
  }
}

export class SameAccountError extends LedgerError {
  readonly code = 'SAME_ACCOUNT';
  readonly status = HttpStatus.UNPROCESSABLE_ENTITY;
  constructor() {
    super('source and destination accounts must be different');
  }
}

export class IdempotencyConflictError extends LedgerError {
  readonly code = 'IDEMPOTENCY_KEY_REUSED';
  readonly status = HttpStatus.CONFLICT;
  constructor(key: string) {
    super(`idempotency key "${key}" was already used with a different request`);
  }
}

export class AlreadyReversedError extends LedgerError {
  readonly code = 'ALREADY_REVERSED';
  readonly status = HttpStatus.CONFLICT;
  constructor(id: string) {
    super(`transaction ${id} was already reversed`);
  }
}

export class NotReversibleError extends LedgerError {
  readonly code = 'NOT_REVERSIBLE';
  readonly status = HttpStatus.UNPROCESSABLE_ENTITY;
  constructor(id: string) {
    super(`transaction ${id} is a reversal and cannot be reversed`);
  }
}

@Catch(LedgerError)
export class LedgerErrorFilter implements ExceptionFilter {
  catch(error: LedgerError, host: ArgumentsHost): void {
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(error.status)
      .json({ error: error.code, message: error.message });
  }
}
