import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule, configureApp } from '../src/app.module';
import { DATABASE_URL, freshLedger } from './helpers';

describe('HTTP API', () => {
  let app: INestApplication;
  let ctx: Awaited<ReturnType<typeof freshLedger>>;

  beforeAll(async () => {
    process.env.DATABASE_URL = DATABASE_URL;
    ctx = await freshLedger(5);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = configureApp(moduleRef.createNestApplication());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await ctx.pool.end();
  });

  it('runs a transfer end to end, with replay on retry', async () => {
    const alice = await ctx.openAccount('alice', 10_000n);
    const bob = (await request(app.getHttpServer()).post('/accounts').send({ name: 'bob', currency: 'BRL' }).expect(201)).body;

    const body = { fromAccountId: alice.id, toAccountId: bob.id, amount: '1250', currency: 'BRL', description: 'invoice 42' };
    const first = await request(app.getHttpServer())
      .post('/transfers')
      .set('Idempotency-Key', 'invoice-42-payment')
      .send(body)
      .expect(201);
    expect(first.headers['idempotent-replayed']).toBe('false');
    expect(first.body.entries).toEqual([
      { accountId: alice.id, amount: '-1250', currency: 'BRL' },
      { accountId: bob.id, amount: '1250', currency: 'BRL' },
    ]);

    const retry = await request(app.getHttpServer())
      .post('/transfers')
      .set('Idempotency-Key', 'invoice-42-payment')
      .send(body)
      .expect(200);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.id).toBe(first.body.id);

    const account = await request(app.getHttpServer()).get(`/accounts/${bob.id}`).expect(200);
    expect(account.body.balance).toBe('1250');
  });

  it('maps business errors to clear HTTP responses', async () => {
    const poor = await ctx.openAccount('poor', 10n);
    const rich = await ctx.openAccount('rich');
    const server = app.getHttpServer();
    const body = { fromAccountId: poor.id, toAccountId: rich.id, amount: '500', currency: 'BRL' };

    await request(server).post('/transfers').send(body).expect(400); // no Idempotency-Key
    await request(server).post('/transfers').set('Idempotency-Key', 'bad-amount-1').send({ ...body, amount: '10.5' }).expect(400);

    const funds = await request(server).post('/transfers').set('Idempotency-Key', 'too-much-0001').send(body).expect(422);
    expect(funds.body.error).toBe('INSUFFICIENT_FUNDS');

    const missing = await request(server)
      .post('/transfers')
      .set('Idempotency-Key', 'ghost-account-1')
      .send({ ...body, toAccountId: '00000000-0000-4000-8000-000000000000' })
      .expect(404);
    expect(missing.body.error).toBe('ACCOUNT_NOT_FOUND');
  });
});
