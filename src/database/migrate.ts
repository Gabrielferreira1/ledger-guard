import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { Pool } from 'pg';
import { createPool } from './database.module';

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations');

/** Applies every .sql file in /migrations in name order. Each file is idempotent. */
export async function migrate(pool: Pool): Promise<void> {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    await pool.query(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
  }
}

if (require.main === module) {
  const pool = createPool();
  migrate(pool)
    .then(() => console.log('migrations applied'))
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
