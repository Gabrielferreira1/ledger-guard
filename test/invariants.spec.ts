import { CurrencyMismatchError, SameAccountError } from '../src/ledger/ledger.errors';
import { freshLedger } from './helpers';

describe('invariants enforced by the database itself', () => {
  let ctx: Awaited<ReturnType<typeof freshLedger>>;

  beforeAll(async () => {
    ctx = await freshLedger();
  });

  afterAll(async () => {
    await ctx.pool.end();
  });

  it('history is append-only: entries and transactions cannot be edited or deleted', async () => {
    const a = await ctx.openAccount('alice', 500n);

    await expect(ctx.pool.query(`UPDATE entries SET amount = 1000000 WHERE account_id = $1`, [a.id])).rejects.toThrow(
      /append-only/,
    );
    await expect(ctx.pool.query(`DELETE FROM entries WHERE account_id = $1`, [a.id])).rejects.toThrow(/append-only/);
    await expect(ctx.pool.query(`DELETE FROM transactions`)).rejects.toThrow(/append-only/);
    expect(await ctx.balance(a.id)).toBe(500n);
  });

  it('an unbalanced transaction is refused at COMMIT, even if the application has a bug', async () => {
    const a = await ctx.openAccount('bob');
    const client = await ctx.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO transactions (idempotency_key, request_hash, kind) VALUES ('manual-bug-0001', 'x', 'transfer') RETURNING id`,
      );
      // Credit with no matching debit: money out of thin air.
      await client.query(`INSERT INTO entries (transaction_id, account_id, amount, currency) VALUES ($1, $2, 1000, 'BRL')`, [
        rows[0].id,
        a.id,
      ]);
      await expect(client.query('COMMIT')).rejects.toThrow(/unbalanced transaction/);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    expect(await ctx.balance(a.id)).toBe(0n);
  });

  it('an entry can never use a currency different from its account', async () => {
    const brl = await ctx.openAccount('carol', 100n);
    const usd = await ctx.ledger.createAccount({ name: 'dave-usd', currency: 'USD' });

    await expect(
      ctx.ledger.transfer({ idempotencyKey: ctx.key('fx'), fromAccountId: brl.id, toAccountId: usd.id, amount: 10n, currency: 'BRL' }),
    ).rejects.toBeInstanceOf(CurrencyMismatchError);
    expect(await ctx.balance(brl.id)).toBe(100n);
  });

  it('a transfer to the same account is rejected', async () => {
    const a = await ctx.openAccount('erin', 100n);
    await expect(
      ctx.ledger.transfer({ idempotencyKey: ctx.key('self'), fromAccountId: a.id, toAccountId: a.id, amount: 1n, currency: 'BRL' }),
    ).rejects.toBeInstanceOf(SameAccountError);
  });

  it('the whole ledger always sums to zero', async () => {
    expect(await ctx.ledger.totalOfAllEntries()).toBe(0n);
  });
});
