import { INestApplication, Module, ValidationPipe } from '@nestjs/common';
import { DatabaseModule } from './database/database.module';
import { LedgerErrorFilter } from './ledger/ledger.errors';
import { LedgerModule } from './ledger/ledger.module';

@Module({
  imports: [DatabaseModule, LedgerModule],
})
export class AppModule {}

/** Shared by main.ts and the e2e tests so both run the exact same pipeline. */
export function configureApp(app: INestApplication): INestApplication {
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new LedgerErrorFilter());
  app.enableShutdownHooks();
  return app;
}
