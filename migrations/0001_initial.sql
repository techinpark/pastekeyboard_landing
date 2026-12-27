CREATE TABLE surveys (
  id TEXT PRIMARY KEY,
  form_name TEXT NOT NULL CHECK (form_name IN ('premium-survey','churn-survey')),
  created_at TEXT NOT NULL,
  data TEXT NOT NULL CHECK (json_valid(data)),
  delivery TEXT NOT NULL DEFAULT 'pending'
    CHECK (delivery IN ('pending','sent','failed','imported'))
);
CREATE TABLE webhook_events (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('processing','done')),
  updated_at INTEGER NOT NULL
);
