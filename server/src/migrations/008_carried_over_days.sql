-- Days carried in from the year before: zero, or negative when that year was overdrawn. Unused days are not carried.
-- Kept up to date by server/src/lib/balances.js. Days left = allotted_days + carried_over_days - used_days.
ALTER TABLE leave_balances ADD COLUMN IF NOT EXISTS carried_over_days NUMERIC(6,1) NOT NULL DEFAULT 0;
