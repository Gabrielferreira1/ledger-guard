import { InsufficientFundsError } from '../src/ledger/ledger.errors';
import { freshLedger, settle } from './helpers';

describe('concurrency: money is never created, lost or overdrawn', () => {
  let ctx: Awaited<ReturnType<typeof freshLedger>>;

  beforeAll(async () => {
    ctx = await freshLedger();
  });

  afterAll(async () => {
    await ctx.pool.end();
  });

  it('1,000 simultaneous transfers from the same account land exactly once each', async () => {
    const a = await ctx.openAccount('alice', 1_000_000n);
    const b = await ctx.openAccount('bob');

    const { fulfilled, rejected } = await settle(
      Array.from({ length: 1000 }, () => () =>
        ctx.ledger.transfer({
          idempotencyKey: ctx.key('t'),
          fromAccountId: a.id,
          toAccountId: b.id,
          amount: 100n,
          currency: 'BRL',
        }),
      ),
    );

    expect(rejected).toEqual([]);
    expect(fulfilled).toHaveLength(1000);
    expect(await ctx.balance(a.id)).toBe(900_000n);
    expect(await ctx.balance(b.id)).toBe(100_000n);
    expect(await ctx.ledger.totalOfAllEntries()).toBe(0n);
  });

  it('opposite transfers (A->B and B->A) at the same time never deadlock', async () => {
    const a = await ctx.openAccount('carol', 100_000n);
    const b = await ctx.openAccount('dave', 100_000n);

    const tasks = Array.from({ length: 1000 }, (_, i) => () =>
      ctx.ledger.transfer({
        idempotencyKey: ctx.key('x'),
        fromAccountId: i % 2 ? a.id : b.id,
        toAccountId: i % 2 ? b.id : a.id,
        amount: 7n,
        currency: 'BRL',
      }),
    );
    const { rejected } = await settle(tasks);

    expect(rejected).toEqual([]);
    expect(await ctx.balance(a.id)).toBe(100_000n);
    expect(await ctx.balance(b.id)).toBe(100_000n);
    expect(await ctx.ledger.totalOfAllEntries()).toBe(0n);
  });

  it('a race to spend the same balance lets exactly the affordable transfers through', async () => {
    const a = await ctx.openAccount('erin', 1_000n);
    const b = await ctx.openAccount('frank');

    const { fulfilled, rejected } = await settle(
      Array.from({ length: 50 }, () => () =>
        ctx.ledger.transfer({
          idempotencyKey: ctx.key('race'),
          fromAccountId: a.id,
          toAccountId: b.id,
          amount: 100n,
          currency: 'BRL',
        }),
      ),
    );

    expect(fulfilled).toHaveLength(10);
    expect(rejected).toHaveLength(40);
    expect(rejected.every((e) => e instanceof InsufficientFundsError)).toBe(true);
    expect(await ctx.balance(a.id)).toBe(0n);
    expect(await ctx.balance(b.id)).toBe(1_000n);
  });
});
