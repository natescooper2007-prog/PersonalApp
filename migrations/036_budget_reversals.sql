-- Budget: pending-hold reversals and returned e-transfers.
--   A card purchase and the credit that cancels it (a "correction" or "pos return" with the
--   same merchant key and amount within 3 days) are both excluded as 'reversed', each
--   pointing at the other with paired_id. Hidden by default and not counted.
--   no_pair = the person put a reversed row back, so the pair is never made again.
--   'e_transfer_return' = an Interac e-transfer that came back.
-- Merchant key versions: when the key rules in core/budget-normalize.js change (KEY_VERSION),
--   keys are recomputed and saved rules follow them instead of silently stopping matching.
--   merchant_text = the bank's merchant text with its spacing (its fixed-width layout), long
--   digit runs masked, so a key can be recomputed; rows imported before this have none
--   until the same file is uploaded again. budget_key_moves = old key -> new key, per person.
--   Rows from before this were made with version 1.

ALTER TABLE budget_transactions DROP CONSTRAINT budget_transactions_excluded_reason_check;
ALTER TABLE budget_transactions ADD CONSTRAINT budget_transactions_excluded_reason_check CHECK (excluded_reason IN (
  'income', 'transfer', 'card_payment', 'cash', 'bank_fee', 'interest', 'e_transfer', 'manual',
  'e_transfer_return', 'reversed'
));

ALTER TABLE budget_transactions ADD COLUMN merchant_text TEXT CHECK (length(merchant_text) <= 200 AND merchant_text !~ '[0-9]{8,}');
ALTER TABLE budget_transactions ADD COLUMN key_version SMALLINT NOT NULL DEFAULT 1 CHECK (key_version >= 1);
ALTER TABLE merchant_rules ADD COLUMN key_version SMALLINT NOT NULL DEFAULT 1 CHECK (key_version >= 1);
ALTER TABLE budget_suggestions ADD COLUMN key_version SMALLINT NOT NULL DEFAULT 1 CHECK (key_version >= 1);

CREATE TABLE budget_key_moves (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_version SMALLINT NOT NULL,
  from_key TEXT NOT NULL CHECK (length(from_key) BETWEEN 1 AND 100),
  to_version SMALLINT NOT NULL CHECK (to_version > from_version),
  to_key TEXT NOT NULL CHECK (length(to_key) BETWEEN 1 AND 100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, from_version, from_key, to_version, to_key)
);

ALTER TABLE budget_transactions ADD COLUMN paired_id BIGINT;
ALTER TABLE budget_transactions ADD COLUMN no_pair BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE budget_transactions ADD CONSTRAINT budget_transactions_paired_check
  CHECK (paired_id IS NULL OR excluded_reason = 'reversed');

-- Rows imported before this: personal transfers keep no name ("Pc transfer"), and returned
-- e-transfers are no longer counted as income. A rename that would collide with a row
-- already called "Pc transfer" is left as it is.
UPDATE budget_transactions t SET description = 'Pc transfer', updated_at = NOW()
WHERE t.description ~* '^pc (from|to)( |$)'
  AND NOT EXISTS (
    SELECT 1 FROM budget_transactions o
    WHERE o.user_id = t.user_id AND o.local_date = t.local_date AND o.description = 'Pc transfer'
      AND o.amount_cents = t.amount_cents AND o.occurrence = t.occurrence
  );
UPDATE budget_transactions SET bucket = 'excluded', excluded_reason = 'transfer', category_id = NULL,
  classified_by = NULL, needs_check = FALSE, updated_at = NOW()
WHERE description = 'Pc transfer' AND bucket = 'purchase' AND classified_by IS DISTINCT FROM 'manual';
UPDATE budget_transactions SET excluded_reason = 'e_transfer_return', updated_at = NOW()
WHERE bank_kind = 'deposit' AND description ~* 'interac e-?transfer rtn' AND excluded_reason = 'income';
