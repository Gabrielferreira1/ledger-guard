import { Pool } from 'pg';
import { migrate } from '../src/database/migrate';
import { LedgerService } from '../src/ledger/ledger.service';

export const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/ledger_test';

/** Fresh schema for every test file: tests never depend on leftovers from another run. */
export async function freshLedger(poolSize = 20) {
  // Tests wipe the schema: refuse to run against anything that is not clearly a test database.
  const dbName = new URL(DATABASE_URL).pathname.slice(1);
  if (!dbName.endsWith('_test')) {
    throw new Error(`refusing to reset "${dbName}": test database names must end with _test`);
  }
  const pool = new Pool({ connectionString: DATABASE_URL, max: poolSize });
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);
  const ledger = new LedgerService(pool);

  // Money enters the ledger from a system account allowed to go negative (think: the payment provider).
  const external = await ledger.createAccount({ name: 'external:psp', currency: 'BRL', allowNegative: true });

  let seq = 0;
  const key = (prefix = 'k') => `${prefix}-${Date.now()}-${++seq}-${Math.random().toString(36).slice(2, 8)}`;

  async function openAccount(name: string, initialBalance = 0n) {
    const account = await ledger.createAccount({ name, currency: 'BRL' });
    if (initialBalance > 0n) {
      await ledger.transfer({
        idempotencyKey: key('deposit'),
        fromAccountId: external.id,
        toAccountId: account.id,
        amount: initialBalance,
        currency: 'BRL',
      });
    }
    return account;
  }

  const balance = async (id: string) => BigInt((await ledger.getAccount(id)).balance);
  const count = async (table: 'transactions' | 'entries') =>
    Number((await pool.query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0].n);

  return { pool, ledger, external, key, openAccount, balance, count };
}

/** Runs all promises and reports how many fulfilled / rejected, keeping the rejection reasons. */
export async function settle<T>(tasks: Array<() => Promise<T>>) {
  const results = await Promise.allSettled(tasks.map((t) => t()));
  const fulfilled = results
    .filter((r): r is PromiseFulfilledResult<Awaited<T>> => r.status === 'fulfilled')
    .map((r) => r.value);
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => r.reason);
  return { fulfilled, rejected };
}
