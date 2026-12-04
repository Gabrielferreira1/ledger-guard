import { IsBoolean, IsOptional, IsString, IsUUID, Length, Matches, MaxLength } from 'class-validator';

/** Up to 18 digits keeps every amount inside a signed 64-bit integer (bigint). */
export const AMOUNT_PATTERN = /^[1-9][0-9]{0,17}$/;
export const CURRENCY_PATTERN = /^[A-Z]{3}$/;
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

export class CreateAccountDto {
  @IsString()
  @Length(1, 120)
  name!: string;

  @Matches(CURRENCY_PATTERN, { message: 'currency must be an ISO 4217 code such as BRL' })
  currency!: string;

  @IsOptional()
  @IsBoolean()
  allowNegative?: boolean;
}

export class TransferDto {
  @IsUUID()
  fromAccountId!: string;

  @IsUUID()
  toAccountId!: string;

  /** Integer amount in minor units, as a string (e.g. "1050" = 10.50). */
  @Matches(AMOUNT_PATTERN, { message: 'amount must be a positive integer in minor units, sent as a string' })
  amount!: string;

  @Matches(CURRENCY_PATTERN, { message: 'currency must be an ISO 4217 code such as BRL' })
  currency!: string;

  @IsOptional()
  @IsString()
  @MaxLength(280)
  description?: string;
}

export class ReversalDto {
  @IsOptional()
  @IsString()
  @MaxLength(280)
  description?: string;
}
