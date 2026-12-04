import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule, configureApp } from './app.module';
import { createPool } from './database/database.module';
import { migrate } from './database/migrate';

async function bootstrap() {
  if (process.env.MIGRATE_ON_BOOT === 'true') {
    const pool = createPool();
    await migrate(pool);
    await pool.end();
  }
  const app = configureApp(await NestFactory.create(AppModule));
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
  console.log(`ledger-guard listening on :${port}`);
}

bootstrap();
