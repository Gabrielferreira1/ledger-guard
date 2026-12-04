# ledger-guard

![CI](../../actions/workflows/ci.yml/badge.svg)

**A double-entry ledger API that cannot duplicate, lose or overdraw money, even when 1,000 requests hit the same account at once.**

NestJS · TypeScript · PostgreSQL · Docker · Jest

> 🇧🇷 [Resumo em português](#-resumo-em-português) no final.

---

## The problem

Most money bugs are not in the happy path. They show up when:

| What goes wrong in production | Typical consequence |
|---|---|
| The client times out and **retries** a payment that actually succeeded | Customer charged twice |
| Two requests **race** to spend the same balance | Account goes negative |
| Two transfers A→B and B→A lock rows in opposite order | **Deadlock**, failed payments |
| A `balance` column is updated separately from the history | Balance drifts from what really happened |
| Someone "fixes" a wrong transaction with `UPDATE` / `DELETE` | Audit trail destroyed |
| A code bug writes a credit without the matching debit | Money created out of thin air |

`ledger-guard` is a small, focused service that closes each of these doors, and **proves it with tests that run against a real PostgreSQL**.

## Guarantees and how they are enforced

| Guarantee | Mechanism | Proven by |
|---|---|---|
| A retried request never runs twice | `Idempotency-Key` header + `UNIQUE` index + request hash | 100 concurrent retries → exactly 1 transaction |
| Reusing a key for a different request is rejected | SHA-256 of the canonical request stored with the key | Same key, different payload → `409` |
| No overdraft under concurrency | Account row lock (`SELECT … FOR UPDATE`) before reading the balance | 50 racing transfers on a 1,000 balance → exactly 10 succeed |
| No deadlocks | Locks are always acquired in the same global order (by account id) | 1,000 crossing A→B / B→A transfers, zero failures |
| Every transaction is balanced | Deferred constraint trigger: `SUM(entries) = 0` checked at `COMMIT` | Manually inserted unbalanced transaction is refused |
| History is immutable | Triggers block `UPDATE`/`DELETE` on `entries` and `transactions` | Edits and deletes raise errors |
| Undo without rewriting history | Reversal = new compensating transaction, at most one per transfer | 20 racing reversals → exactly 1 wins |
| Balance can never drift | No `balance` column: balance is `SUM(entries)` | Global ledger sum is always `0` |
| No floating-point money | Integers in minor units (`bigint`), sent as strings in JSON | `"10.5"` is rejected with `400` |

## Design decisions

### Double-entry, balance derived from entries
Every transfer writes two entries: `-amount` on the source and `+amount` on the destination. Money enters the system through a **system account** that is allowed to go negative (think: the payment provider). That account shows how much is owed to the outside world, and the whole ledger always sums to zero.

### Why READ COMMITTED + ordered row locks (and not just `SERIALIZABLE`)
The first idea is usually "use `SERIALIZABLE` and you are safe". It is correct, but on a **hot account** it turns into a retry storm. Every concurrent transfer reads the same entries, PostgreSQL detects the conflicts and aborts most of them, and throughput collapses.

This service uses **pessimistic locking** instead:

1. Lock the involved account rows with `SELECT … FOR UPDATE`, **always in ascending id order**. Two transfers can never wait on each other in a cycle, so there are no deadlocks.
2. Only then read the balance. Under `READ COMMITTED`, each statement takes a fresh snapshot, so the read sees every transfer committed before the lock was granted.
3. Insert the transaction and its entries, then commit. The deferred trigger validates the balance rule.

Serialization and deadlock errors are still retried with jittered backoff, as a safety net.

### Idempotency, step by step

```mermaid
sequenceDiagram
    participant C as Client
    participant API as ledger-guard
    participant DB as PostgreSQL
    C->>API: POST /transfers (Idempotency-Key: K)
    API->>DB: key K exists?
    alt already processed
        DB-->>API: original transaction + request hash
        API-->>C: 200 + same body (Idempotent-Replayed: true)<br/>or 409 if the payload differs
    else new key
        API->>DB: BEGIN, lock accounts in id order
        API->>DB: key K exists? (re-check after the lock)
        API->>DB: balance = SUM(entries) ≥ amount?
        API->>DB: INSERT transaction + 2 entries, COMMIT
        API-->>C: 201 Created
    end
```

The re-check after the lock is what makes 100 simultaneous retries safe. The first one commits, and the others wake up holding the lock, find the key and replay it. If two requests with the same key target different accounts, the `UNIQUE` index picks the winner, and the loser replays it or gets `409`.

### Corrections by compensation
`POST /transfers/:id/reversal` appends a new transaction with the opposite entries. The original stays untouched. A `UNIQUE (reverses_id)` constraint guarantees a transfer is reversed at most once, even when many requests race. A reversal is refused if the receiver has already spent the money.

### The database is the last line of defense
Business rules live in the service, but the critical invariants (balanced transactions, append-only history, currency consistency, one transaction per key, one reversal per transfer) are also enforced by PostgreSQL. A future bug, a script or a manual `psql` session cannot break them.

## API

| Method | Path | Notes |
|---|---|---|
| `POST` | `/accounts` | `{ name, currency, allowNegative? }` |
| `GET` | `/accounts/:id` | Returns the balance (derived from entries) |
| `GET` | `/accounts/:id/entries?limit=50` | Account statement, newest first |
| `POST` | `/transfers` | Header `Idempotency-Key` required. `{ fromAccountId, toAccountId, amount, currency, description? }` |
| `POST` | `/transfers/:id/reversal` | Header `Idempotency-Key` required. `{ description? }` |
| `GET` | `/health` | Liveness |

Responses: `201` new transaction · `200` replay (`Idempotent-Replayed: true`) · `400` invalid input · `404` unknown account or transaction · `409` key reused with another payload, or already reversed · `422` insufficient funds, currency mismatch or same account.

```bash
# money enters through a system account
curl -X POST localhost:3000/accounts -H 'content-type: application/json' \
  -d '{"name":"external:psp","currency":"BRL","allowNegative":true}'

curl -X POST localhost:3000/transfers \
  -H 'content-type: application/json' -H 'Idempotency-Key: invoice-42-payment' \
  -d '{"fromAccountId":"<psp-id>","toAccountId":"<alice-id>","amount":"1250","currency":"BRL"}'
# run it again: 200 + Idempotent-Replayed: true, nothing is charged twice
```

## Running

```bash
docker compose up --build          # API on :3000, Postgres on :5432, migrations on boot
```

Tests (they run against a real PostgreSQL, no mocks):

```bash
docker compose up -d db
npm ci
DATABASE_URL=postgres://postgres:postgres@localhost:5432/ledger_test npm test
```

The test helper refuses to run against any database whose name does not end in `_test`, because it wipes the schema.

```
PASS test/concurrency.spec.ts   1,000 concurrent transfers, crossing transfers, overdraft race
PASS test/idempotency.spec.ts   100 concurrent retries, late retry, key reuse under concurrency
PASS test/invariants.spec.ts    append-only, unbalanced commit refused, currency, ledger sums to 0
PASS test/reversal.spec.ts      compensation, 20 racing reversals, already-spent funds
PASS test/api.e2e.spec.ts       HTTP status codes, replay header, validation
Tests: 18 passed
```

## Project structure

```
migrations/001_ledger.sql       schema + invariants enforced by triggers and constraints
src/database/transaction.ts     transaction runner with retry on deadlock/serialization
src/ledger/ledger.service.ts    transfers, reversals, idempotency, ordered locking
src/ledger/ledger.controller.ts HTTP layer (validation, status codes, replay header)
test/                           concurrency, idempotency, invariants, reversal, e2e
```

## Trade-offs and next steps

- **Very hot accounts:** every transfer from the same account is serialized by its row lock. That is the correct behavior, but at very high volume I would add periodic **balance snapshots** so the balance read does not scan the full history, or shard the hot account.
- **Failed requests are not stored under their key:** a retry after an `insufficient funds` error is re-evaluated. Some APIs (e.g. Stripe) store the failure as well; this is a product decision.
- **Events:** a transactional **outbox** table would let other services react to transfers without dual writes.
- **Multi-currency:** conversions would be modeled as two balanced legs through FX accounts.

---

## 🇧🇷 Resumo em português

**ledger-guard** é uma API de razão contábil de partidas dobradas (*double-entry ledger*) que não duplica, não perde e não deixa saldo negativo, mesmo com mil requisições simultâneas na mesma conta.

- **Idempotência:** o header `Idempotency-Key` e um índice único garantem que um retry nunca cobra duas vezes. Uma chave reutilizada com outro payload recebe `409`.
- **Concorrência:** as contas são travadas com `SELECT … FOR UPDATE`, sempre na mesma ordem. Isso evita saldo negativo e elimina deadlocks.
- **Saldo derivado:** não existe coluna de saldo; o saldo é a soma dos lançamentos.
- **Histórico imutável:** triggers bloqueiam `UPDATE` e `DELETE`. Estornos são novas transações compensatórias, no máximo uma por transferência.
- **Invariantes no banco:** toda transação soma zero, conferido no `COMMIT`. Mesmo um bug ou um script manual não consegue quebrar essa regra.
- **Testado de verdade:** 18 testes contra PostgreSQL real, incluindo 1.000 transferências concorrentes e corridas de saldo, de idempotência e de estorno.

Projeto pessoal e de estudo, construído do zero com dados fictícios.

## License

MIT
