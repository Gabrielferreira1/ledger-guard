-- ledger-guard schema
-- Rules enforced by the database itself, not only by the application:
--   1. Every transaction is balanced: the sum of its entries is exactly zero.
--   2. History is append-only: entries and transactions cannot be updated or deleted.
--   3. An entry's currency always matches its account's currency.
--   4. An idempotency key can produce at most one transaction.
--   5. A transaction can be reversed at most once.

CREATE TABLE IF NOT EXISTS accounts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text        NOT NULL,
  currency       char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- Only system accounts (e.g. the external funding source) may go negative.
  allow_negative boolean     NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS transactions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text        NOT NULL UNIQUE,
  request_hash    text        NOT NULL,
  kind            text        NOT NULL CHECK (kind IN ('transfer', 'reversal')),
  reverses_id     uuid        UNIQUE REFERENCES transactions (id),
  description     text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'reversal') = (reverses_id IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS entries (
  id             bigserial PRIMARY KEY,
  transaction_id uuid        NOT NULL REFERENCES transactions (id),
  account_id     uuid        NOT NULL REFERENCES accounts (id),
  -- Money is an integer in minor units (cents). Negative = debit, positive = credit.
  amount         bigint      NOT NULL CHECK (amount <> 0),
  currency       char(3)     NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS entries_account_idx ON entries (account_id) INCLUDE (amount);
CREATE INDEX IF NOT EXISTS entries_transaction_idx ON entries (transaction_id);

-- Rule 1: checked at COMMIT, after all entries of the transaction were inserted.
CREATE OR REPLACE FUNCTION ledger_assert_balanced() RETURNS trigger AS $$
DECLARE
  total bigint;
BEGIN
  SELECT COALESCE(SUM(amount), 0) INTO total FROM entries WHERE transaction_id = NEW.transaction_id;
  IF total <> 0 THEN
    RAISE EXCEPTION 'unbalanced transaction % (sum of entries = %)', NEW.transaction_id, total
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS entries_balanced ON entries;
CREATE CONSTRAINT TRIGGER entries_balanced
  AFTER INSERT ON entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_assert_balanced();

-- Rule 2
CREATE OR REPLACE FUNCTION ledger_forbid_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger is append-only: % on % is not allowed', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS entries_append_only ON entries;
CREATE TRIGGER entries_append_only
  BEFORE UPDATE OR DELETE ON entries
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_mutation();

DROP TRIGGER IF EXISTS transactions_append_only ON transactions;
CREATE TRIGGER transactions_append_only
  BEFORE UPDATE OR DELETE ON transactions
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_mutation();

-- Rule 3
CREATE OR REPLACE FUNCTION ledger_assert_entry_currency() RETURNS trigger AS $$
BEGIN
  IF NEW.currency <> (SELECT currency FROM accounts WHERE id = NEW.account_id) THEN
    RAISE EXCEPTION 'entry currency % does not match account %', NEW.currency, NEW.account_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS entries_currency ON entries;
CREATE TRIGGER entries_currency
  BEFORE INSERT ON entries
  FOR EACH ROW EXECUTE FUNCTION ledger_assert_entry_currency();
