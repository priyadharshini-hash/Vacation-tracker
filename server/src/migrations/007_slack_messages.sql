-- Slack messages sent to approvers about a request, so they can be updated (buttons removed) once it is decided.
CREATE TABLE IF NOT EXISTS slack_request_messages (
  request_id INTEGER NOT NULL REFERENCES leave_requests(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  ts TEXT NOT NULL,
  PRIMARY KEY (channel, ts)
);
CREATE INDEX IF NOT EXISTS idx_slack_request_messages_request ON slack_request_messages(request_id);
