import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { Pool, PoolClient } from 'pg';
import { PG_POOL } from '../database/database.module';
import { pgCode, withTransaction } from '../database/transaction';
import {
  AccountNotFoundError,
  AlreadyReversedError,
  CurrencyMismatchError,
  IdempotencyConflictError,
  InsufficientFundsError,
  NotReversibleError,
  SameAccountError,
  TransactionNotFoundError,
} from './ledger.errors';

type Db = Pool | PoolClient;

export interface Account {
  id: string;
  name: string;
  currency: string;
  allowNegative: boolean;
  balance: string;
  createdAt: Date;
}

export interface EntryView {
  accountId: string;
  amount: string;
  currency: string;
}

export interface TransactionView {
  id: string;
  kind: 'transfer' | 'reversal';
  reversesId: string | null;
  description: string | null;
  createdAt: Date;
  entries: EntryView[];
}

export interface WriteResult {
  transaction: TransactionView;
  /** true when the idempotency key was seen before and the original result is returned. */
  replayed: boolean;
}

export interface TransferCommand {
  idempotencyKey: string;
  fromAccountId: string;
  toAccountId: string;
  amount: bigint;
  currency: string;
  description?: string;
}

interface LockedAccount {
  id: string;
  currency: string;
  allow_negative: boolean;
}

interface TransactionRow {
  id: string;
  request_hash: string;
}

const UNIQUE_VIOLATION = '23505';

@Injectable()
export class LedgerService {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async createAccount(input: { name: string; currency: string; allowNegative?: boolean }): Promise<Account> {
    const { rows } = await this.pool.query(
      `INSERT INTO accounts (name, currency, allow_negative) VALUES ($1, $2, $3) RETURNING id`,
      [input.name, input.currency, input.allowNegative ?? false],
    );
    return this.getAccount(rows[0].id);
  }

  async getAccount(id: string): Promise<Account> {
    const { rows } = await this.pool.query(
      `SELECT a.id, a.name, a.currency, a.allow_negative, a.created_at,
              COALESCE((SELECT SUM(e.amount) FROM entries e WHERE e.account_id = a.id), 0)::text AS balance
         FROM accounts a WHERE a.id = $1`,
      [id],
    );
    if (!rows[0]) throw new AccountNotFoundError(id);
    const r = rows[0];
    return {
      id: r.id,
      name: r.name,
      currency: r.currency,
      allowNegative: r.allow_negative,
      balance: r.balance,
      createdAt: r.created_at,
    };
  }

  async listEntries(accountId: string, limit = 50) {
    await this.getAccount(accountId);
    const { rows } = await this.pool.query(
      `SELECT e.id::text, e.transaction_id, t.kind, e.amount::text, e.currency, e.created_at
         FROM entries e JOIN transactions t ON t.id = e.transaction_id
        WHERE e.account_id = $1
        ORDER BY e.id DESC
        LIMIT $2`,
      [accountId, Math.min(Math.max(limit, 1), 500)],
    );
    return rows.map((r) => ({
      id: r.id,
      transactionId: r.transaction_id,
      kind: r.kind,
      amount: r.amount,
      currency: r.currency,
      createdAt: r.created_at,
    }));
  }

  /**
   * Moves money between two accounts as one balanced transaction.
   * Safe to call any number of times, concurrently, with the same idempotency key.
   */
  async transfer(cmd: TransferCommand): Promise<WriteResult> {
    if (cmd.amount <= 0n) throw new RangeError('amount must be positive');
    if (cmd.fromAccountId === cmd.toAccountId) throw new SameAccountError();

    const requestHash = hashRequest({
      op: 'transfer',
      from: cmd.fromAccountId,
      to: cmd.toAccountId,
      amount: cmd.amount.toString(),
      currency: cmd.currency,
      description: cmd.description ?? null,
    });

    return this.idempotent(cmd.idempotencyKey, requestHash, () =>
      withTransaction(this.pool, async (client) => {
        const accounts = await this.lockAccounts(client, [cmd.fromAccountId, cmd.toAccountId]);

        // Re-check after the locks: a concurrent request with the same key may have just committed.
        const existing = await this.findByKey(client, cmd.idempotencyKey);
        if (existing) return this.replay(client, existing, cmd.idempotencyKey, requestHash);

        for (const account of accounts.values()) {
          if (account.currency !== cmd.currency) {
            throw new CurrencyMismatchError(account.id, account.currency, cmd.currency);
          }
        }
        await this.assertAvailable(client, accounts.get(cmd.fromAccountId)!, cmd.amount);

        const id = await this.insertTransaction(client, {
          key: cmd.idempotencyKey,
          requestHash,
          kind: 'transfer',
          reversesId: null,
          description: cmd.description ?? null,
        });
        await this.insertEntries(client, id, cmd.currency, [
          [cmd.fromAccountId, -cmd.amount],
          [cmd.toAccountId, cmd.amount],
        ]);
        return { transaction: await this.loadTransaction(client, id), replayed: false };
      }),
    );
  }

  /** Undoes a transfer by appending a compensating transaction. History is never edited. */
  async reverse(transactionId: string, idempotencyKey: string, description?: string): Promise<WriteResult> {
    const requestHash = hashRequest({ op: 'reversal', transactionId, description: description ?? null });

    return this.idempotent(idempotencyKey, requestHash, () =>
      withTransaction(this.pool, async (client) => {
        const original = await client.query(`SELECT kind FROM transactions WHERE id = $1`, [transactionId]);
        if (!original.rows[0]) throw new TransactionNotFoundError(transactionId);
        if (original.rows[0].kind !== 'transfer') throw new NotReversibleError(transactionId);

        const { rows: entries } = await client.query(
          `SELECT account_id, amount::text, currency FROM entries WHERE transaction_id = $1`,
          [transactionId],
        );
        const accounts = await this.lockAccounts(
          client,
          entries.map((e) => e.account_id),
        );

        const existing = await this.findByKey(client, idempotencyKey);
        if (existing) return this.replay(client, existing, idempotencyKey, requestHash);

        const already = await client.query(`SELECT 1 FROM transactions WHERE reverses_id = $1`, [transactionId]);
        if (already.rowCount) throw new AlreadyReversedError(transactionId);

        // The account that received money now gives it back: it must still have it.
        for (const e of entries) {
          const amount = BigInt(e.amount);
          if (amount > 0n) await this.assertAvailable(client, accounts.get(e.account_id)!, amount);
        }

        const id = await this.insertTransaction(client, {
          key: idempotencyKey,
          requestHash,
          kind: 'reversal',
          reversesId: transactionId,
          description: description ?? null,
        });
        await this.insertEntries(
          client,
          id,
          entries[0].currency,
          entries.map((e) => [e.account_id, -BigInt(e.amount)] as [string, bigint]),
        );
        return { transaction: await this.loadTransaction(client, id), replayed: false };
      }),
    ).catch((err) => {
      // Two different keys raced to reverse the same transaction: the unique index picked one winner.
      if (pgCode(err) === UNIQUE_VIOLATION && String(err.constraint).includes('reverses_id')) {
        throw new AlreadyReversedError(transactionId);
      }
      throw err;
    });
  }

  /** Global invariant: across the whole ledger, debits and credits cancel out. */
  async totalOfAllEntries(): Promise<bigint> {
    const { rows } = await this.pool.query(`SELECT COALESCE(SUM(amount), 0)::text AS total FROM entries`);
    return BigInt(rows[0].total);
  }

  // ---------------------------------------------------------------------------

  private async idempotent(
    key: string,
    requestHash: string,
    write: () => Promise<WriteResult>,
  ): Promise<WriteResult> {
    // Fast path: a retry of a request that already completed never touches the locks.
    const existing = await this.findByKey(this.pool, key);
    if (existing) return this.replay(this.pool, existing, key, requestHash);

    try {
      return await write();
    } catch (err) {
      // Same key raced on a different pair of accounts: the unique index on the key picked one winner.
      if (pgCode(err) === UNIQUE_VIOLATION && String((err as { constraint?: string }).constraint).includes('idempotency_key')) {
        const winner = await this.findByKey(this.pool, key);
        if (winner) return this.replay(this.pool, winner, key, requestHash);
      }
      throw err;
    }
  }

  private async replay(db: Db, row: TransactionRow, key: string, requestHash: string): Promise<WriteResult> {
    if (row.request_hash !== requestHash) throw new IdempotencyConflictError(key);
    return { transaction: await this.loadTransaction(db, row.id), replayed: true };
  }

  /**
   * Locks account rows one by one in a global order (by id).
   * Every writer acquires locks in the same order, so two transfers A->B and B->A can never deadlock.
   */
  private async lockAccounts(client: PoolClient, ids: string[]): Promise<Map<string, LockedAccount>> {
    const locked = new Map<string, LockedAccount>();
    for (const id of [...new Set(ids)].sort()) {
      const { rows } = await client.query<LockedAccount>(
        `SELECT id, currency, allow_negative FROM accounts WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (!rows[0]) throw new AccountNotFoundError(id);
      locked.set(id, rows[0]);
    }
    return locked;
  }

  /** Balance is always derived from the entries, read after the account lock is held. */
  private async assertAvailable(client: PoolClient, account: LockedAccount, amount: bigint): Promise<void> {
    if (account.allow_negative) return;
    const { rows } = await client.query(
      `SELECT COALESCE(SUM(amount), 0)::text AS balance FROM entries WHERE account_id = $1`,
      [account.id],
    );
    const balance = BigInt(rows[0].balance);
    if (balance < amount) throw new InsufficientFundsError(account.id, balance, amount);
  }

  private async findByKey(db: Db, key: string): Promise<TransactionRow | undefined> {
    const { rows } = await db.query<TransactionRow>(
      `SELECT id, request_hash FROM transactions WHERE idempotency_key = $1`,
      [key],
    );
    return rows[0];
  }

  private async insertTransaction(
    client: PoolClient,
    t: { key: string; requestHash: string; kind: string; reversesId: string | null; description: string | null },
  ): Promise<string> {
    const { rows } = await client.query(
      `INSERT INTO transactions (idempotency_key, request_hash, kind, reverses_id, description)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [t.key, t.requestHash, t.kind, t.reversesId, t.description],
    );
    return rows[0].id;
  }

  private async insertEntries(
    client: PoolClient,
    transactionId: string,
    currency: string,
    lines: Array<[accountId: string, amount: bigint]>,
  ): Promise<void> {
    for (const [accountId, amount] of lines) {
      await client.query(
        `INSERT INTO entries (transaction_id, account_id, amount, currency) VALUES ($1, $2, $3, $4)`,
        [transactionId, accountId, amount.toString(), currency],
      );
    }
  }

  private async loadTransaction(db: Db, id: string): Promise<TransactionView> {
    const tx = await db.query(
      `SELECT id, kind, reverses_id, description, created_at FROM transactions WHERE id = $1`,
      [id],
    );
    if (!tx.rows[0]) throw new TransactionNotFoundError(id);
    const entries = await db.query(
      `SELECT account_id, amount::text, currency FROM entries WHERE transaction_id = $1 ORDER BY id`,
      [id],
    );
    const t = tx.rows[0];
    return {
      id: t.id,
      kind: t.kind,
      reversesId: t.reverses_id,
      description: t.description,
      createdAt: t.created_at,
      entries: entries.rows.map((e) => ({ accountId: e.account_id, amount: e.amount, currency: e.currency })),
    };
  }
}

function hashRequest(payload: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}
