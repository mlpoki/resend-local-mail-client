import type { MailDatabase } from '../types'
import type { Migration } from '../migrate'

/**
 * Baseline schema, transcribed from `docs/v1-scope.md` §4 without additions,
 * removals or renames.
 *
 * `email_fts` is a contentless-external FTS5 table over `received_emails`, kept
 * in step by the three triggers below. The trigram tokenizer needs SQLite ≥ 3.34,
 * which `openDatabase` checks before any migration runs.
 */
const BASELINE_DDL = `
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE domains (
  id TEXT PRIMARY KEY,
  resend_domain_id TEXT NOT NULL UNIQUE,
  domain_name TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL CHECK (purpose IN ('sending','receiving','both')),
  can_send INTEGER NOT NULL DEFAULT 0,
  can_receive INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN
    ('not_configured','pending_dns','verifying','verified','failed','unknown')),
  dns_snapshot TEXT,
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE sender_identities (
  id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
  email_address TEXT NOT NULL UNIQUE,
  display_name TEXT,
  reply_to TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE received_emails (
  id TEXT PRIMARY KEY,
  resend_email_id TEXT NOT NULL UNIQUE,
  thread_id TEXT NOT NULL,
  from_address TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  text_body TEXT,
  html_body TEXT,
  search_text TEXT NOT NULL DEFAULT '',
  headers_json TEXT,
  message_id TEXT,
  in_reply_to TEXT,
  received_at TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0,
  is_starred INTEGER NOT NULL DEFAULT 0,
  is_archived INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  sync_status TEXT NOT NULL DEFAULT 'complete'
    CHECK (sync_status IN ('complete','partial','failed')),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_received_at ON received_emails(received_at DESC);
CREATE INDEX idx_received_thread ON received_emails(thread_id);
CREATE INDEX idx_received_message_id ON received_emails(message_id);

CREATE TABLE email_recipients (
  email_id TEXT NOT NULL REFERENCES received_emails(id) ON DELETE CASCADE,
  address TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('to','cc','bcc')),
  PRIMARY KEY (email_id, address, kind)
);
CREATE INDEX idx_recipients_address ON email_recipients(address, email_id);

CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  email_id TEXT NOT NULL REFERENCES received_emails(id) ON DELETE CASCADE,
  resend_attachment_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT,
  size INTEGER,
  local_path TEXT,
  download_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (download_status IN ('pending','done','failed','skipped')),
  error_message TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (email_id, resend_attachment_id)
);
CREATE INDEX idx_attachments_email ON attachments(email_id);

CREATE TABLE outbound_emails (
  id TEXT PRIMARY KEY,
  resend_email_id TEXT,
  from_address TEXT NOT NULL,
  from_display_name TEXT,
  reply_to TEXT,
  subject TEXT NOT NULL DEFAULT '',
  html_body TEXT,
  text_body TEXT,
  status TEXT NOT NULL CHECK (status IN
    ('draft','sending','accepted','unknown','failed')),
  idempotency_key TEXT NOT NULL UNIQUE,
  error_code TEXT,
  error_message TEXT,
  in_reply_to TEXT,
  references_json TEXT,
  created_at TEXT NOT NULL,
  accepted_at TEXT,
  delivered_at TEXT,
  deleted_at TEXT
);
CREATE INDEX idx_outbound_status ON outbound_emails(status);

CREATE TABLE outbound_recipients (
  outbound_id TEXT NOT NULL REFERENCES outbound_emails(id) ON DELETE CASCADE,
  address TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('to','cc','bcc')),
  PRIMARY KEY (outbound_id, address, kind)
);

CREATE TABLE sync_state (
  resource TEXT PRIMARY KEY,
  last_seen_id TEXT,
  last_success_at TEXT,
  last_attempt_at TEXT,
  status TEXT NOT NULL,
  error_message TEXT
);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('user','system')),
  target TEXT,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE email_fts USING fts5(
  subject, search_text,
  content='received_emails', content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER received_emails_ai AFTER INSERT ON received_emails BEGIN
  INSERT INTO email_fts (rowid, subject, search_text)
  VALUES (new.rowid, new.subject, new.search_text);
END;

CREATE TRIGGER received_emails_ad AFTER DELETE ON received_emails BEGIN
  INSERT INTO email_fts (email_fts, rowid, subject, search_text)
  VALUES ('delete', old.rowid, old.subject, old.search_text);
END;

CREATE TRIGGER received_emails_au AFTER UPDATE ON received_emails BEGIN
  INSERT INTO email_fts (email_fts, rowid, subject, search_text)
  VALUES ('delete', old.rowid, old.subject, old.search_text);
  INSERT INTO email_fts (rowid, subject, search_text)
  VALUES (new.rowid, new.subject, new.search_text);
END;
`

export const baselineMigration: Migration = {
  id: '0001_baseline',
  up: (database: MailDatabase) => {
    database.exec(BASELINE_DDL)
  },
}

/** Every migration, in apply order. */
export const MIGRATIONS: readonly Migration[] = [baselineMigration]
