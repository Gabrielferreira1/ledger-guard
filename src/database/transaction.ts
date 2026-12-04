import { Pool, PoolClient } from 'pg';

/** Postgres error codes that mean "the same work may succeed if simply retried". */
const RETRYABLE = new Set(['40001' /* serialization_failure */, '40P01' /* deadlock_detected */]);

export function pgCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `work` inside a single database transaction (READ COMMITTED).
 * Correctness comes from pessimistic row locks taken by `work`, not from the isolation level:
 * each statement after a lock sees everything committed before the lock was granted.
 * Transient failures (deadlock / serialization) are retried with jittered backoff.
 */
export async function withTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
  maxAttempts = 5,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (attempt < maxAttempts && RETRYABLE.has(pgCode(err) ?? '')) {
        await sleep(Math.random() * 20 * attempt);
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}
