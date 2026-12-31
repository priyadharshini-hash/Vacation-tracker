-- When true, days overdrawn in this row's year are not taken off the next year's balance.
ALTER TABLE leave_balances ADD COLUMN IF NOT EXISTS overdraft_forgiven BOOLEAN NOT NULL DEFAULT false;
