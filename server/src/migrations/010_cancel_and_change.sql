-- Leave can be cancelled. An employee asks for approved leave to be cancelled; it stays approved until that is agreed.
ALTER TABLE leave_requests DROP CONSTRAINT IF EXISTS leave_requests_status_check;
ALTER TABLE leave_requests ADD CONSTRAINT leave_requests_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled'));
ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS cancel_requested_at TIMESTAMPTZ;
-- While a change to approved leave waits for approval: the leave as it was approved, put back if the change is refused.
ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS approved_before JSONB;
