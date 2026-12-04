import { IdempotencyConflictError } from '../src/ledger/ledger.errors';
import { freshLedger, settle } from './helpers';

describe('idempotency: retries never charge twice', () => {
  let ctx: Awaited<ReturnType<typeof freshLedger>>;

  beforeAll(async () => {
    ctx = await freshLedger();
  });

  afterAll(async () => {
    await ctx.pool.end();
  });

  it('100 simultaneous retries of the same request create exactly one transaction', async () => {
    const a = await ctx.openAccount('alice', 10_000n);
    const b = await ctx.openAccount('bob');
    const before = await ctx.count('transactions');
    const key = ctx.key('payment');

    const { fulfilled, rejected } = await settle(
      Array.from({ length: 100 }, () => () =>
        ctx.ledger.transfer({ idempotencyKey: key, fromAccountId: a.id, toAccountId: b.id, amount: 2_500n, currency: 'BRL' }),
      ),
    );

    expect(rejected).toEqual([]);
    expect(new Set(fulfilled.map((r) => r.transaction.id)).size).toBe(1);
    expect(fulfilled.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await ctx.count('transactions')).toBe(before + 1);
    expect(await ctx.balance(a.id)).toBe(7_500n);
    expect(await ctx.balance(b.id)).toBe(2_500n);
  });

  it('a late retry returns the original result instead of re-running', async () => {
    const a = await ctx.openAccount('carol', 1_000n);
    const b = await ctx.openAccount('dave');
    const cmd = { idempotencyKey: ctx.key('late'), fromAccountId: a.id, toAccountId: b.id, amount: 1_000n, currency: 'BRL' };

    const first = await ctx.ledger.transfer(cmd);
    // The account is now empty: re-running would fail. A replay must still succeed.
    const retry = await ctx.ledger.transfer(cmd);

    expect(first.replayed).toBe(false);
    expect(retry.replayed).toBe(true);
    expect(retry.transaction).toEqual(first.transaction);
    expect(await ctx.balance(a.id)).toBe(0n);
  });

  it('reusing a key with a different payload is rejected, even under concurrency', async () => {
    const a = await ctx.openAccount('erin', 10_000n);
    const b = await ctx.openAccount('frank');
    const c = await ctx.openAccount('grace');
    const key = ctx.key('reuse');

    const { fulfilled, rejected } = await settle(
      Array.from({ length: 20 }, (_, i) => () =>
        ctx.ledger.transfer({
          idempotencyKey: key,
          fromAccountId: a.id,
          toAccountId: i % 2 ? b.id : c.id,
          amount: 100n,
          currency: 'BRL',
        }),
      ),
    );

    const winner = fulfilled.find((r) => !r.replayed)!;
    expect(fulfilled.filter((r) => !r.replayed)).toHaveLength(1);
    expect(fulfilled.every((r) => r.transaction.id === winner.transaction.id)).toBe(true);
    expect(rejected.every((e) => e instanceof IdempotencyConflictError)).toBe(true);
    expect(fulfilled.length + rejected.length).toBe(20);
    expect(await ctx.balance(a.id)).toBe(9_900n);
  });
});
