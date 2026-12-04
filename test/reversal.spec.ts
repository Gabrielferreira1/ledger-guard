import { AlreadyReversedError, InsufficientFundsError, NotReversibleError } from '../src/ledger/ledger.errors';
import { freshLedger, settle } from './helpers';

describe('reversals: undo by compensation, never by editing history', () => {
  let ctx: Awaited<ReturnType<typeof freshLedger>>;

  beforeAll(async () => {
    ctx = await freshLedger();
  });

  afterAll(async () => {
    await ctx.pool.end();
  });

  async function transfer(from: string, to: string, amount: bigint) {
    return (await ctx.ledger.transfer({ idempotencyKey: ctx.key('t'), fromAccountId: from, toAccountId: to, amount, currency: 'BRL' }))
      .transaction;
  }

  it('reversing a transfer restores both balances and keeps both records', async () => {
    const a = await ctx.openAccount('alice', 1_000n);
    const b = await ctx.openAccount('bob');
    const original = await transfer(a.id, b.id, 300n);

    const { transaction: reversal, replayed } = await ctx.ledger.reverse(original.id, ctx.key('rev'), 'customer refund');

    expect(replayed).toBe(false);
    expect(reversal.kind).toBe('reversal');
    expect(reversal.reversesId).toBe(original.id);
    expect(await ctx.balance(a.id)).toBe(1_000n);
    expect(await ctx.balance(b.id)).toBe(0n);
    const history = await ctx.ledger.listEntries(a.id);
    expect(history.map((e) => e.amount)).toEqual(['300', '-300', '1000']);
  });

  it('20 different requests racing to reverse the same transfer: exactly one wins', async () => {
    const a = await ctx.openAccount('carol', 1_000n);
    const b = await ctx.openAccount('dave');
    const original = await transfer(a.id, b.id, 400n);

    const { fulfilled, rejected } = await settle(
      Array.from({ length: 20 }, () => () => ctx.ledger.reverse(original.id, ctx.key('race-rev'))),
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(19);
    expect(rejected.every((e) => e instanceof AlreadyReversedError)).toBe(true);
    expect(await ctx.balance(a.id)).toBe(1_000n);
  });

  it('retrying the same reversal request replays it', async () => {
    const a = await ctx.openAccount('erin', 500n);
    const b = await ctx.openAccount('frank');
    const original = await transfer(a.id, b.id, 200n);
    const key = ctx.key('rev-retry');

    const first = await ctx.ledger.reverse(original.id, key);
    const again = await ctx.ledger.reverse(original.id, key);

    expect(again.replayed).toBe(true);
    expect(again.transaction.id).toBe(first.transaction.id);
  });

  it('a reversal cannot be reversed', async () => {
    const a = await ctx.openAccount('grace', 500n);
    const b = await ctx.openAccount('heidi');
    const original = await transfer(a.id, b.id, 100n);
    const { transaction: reversal } = await ctx.ledger.reverse(original.id, ctx.key('rev'));

    await expect(ctx.ledger.reverse(reversal.id, ctx.key('rev-rev'))).rejects.toBeInstanceOf(NotReversibleError);
  });

  it('cannot reverse money the receiver has already spent', async () => {
    const a = await ctx.openAccount('ivan', 500n);
    const b = await ctx.openAccount('judy');
    const c = await ctx.openAccount('mallory');
    const original = await transfer(a.id, b.id, 500n);
    await transfer(b.id, c.id, 500n);

    await expect(ctx.ledger.reverse(original.id, ctx.key('rev'))).rejects.toBeInstanceOf(InsufficientFundsError);
    expect(await ctx.balance(b.id)).toBe(0n);
  });
});
