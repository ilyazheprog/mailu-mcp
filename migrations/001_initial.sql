CREATE TABLE drafts (
 id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'draft',
 content TEXT NOT NULL, remote TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE draft_revisions (
 draft_id TEXT NOT NULL REFERENCES drafts(id), revision INTEGER NOT NULL, content TEXT NOT NULL,
 created_at INTEGER NOT NULL, PRIMARY KEY(draft_id, revision)
);
CREATE TABLE send_confirmations (
 nonce TEXT PRIMARY KEY, action TEXT NOT NULL, target TEXT NOT NULL, revision INTEGER NOT NULL,
 snapshot_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE outbound_messages (
 draft_id TEXT PRIMARY KEY REFERENCES drafts(id), revision INTEGER NOT NULL, message_id TEXT UNIQUE NOT NULL,
 fingerprint TEXT NOT NULL, raw_message BLOB NOT NULL, state TEXT NOT NULL,
 smtp_accepted_at INTEGER, smtp_response_code INTEGER, smtp_recipients TEXT, sent_location TEXT,
 archive_started_at INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX outbound_fingerprint ON outbound_messages(fingerprint, state);
CREATE INDEX outbound_hour ON outbound_messages(created_at);
CREATE TABLE attachments (
 id TEXT PRIMARY KEY, filename TEXT NOT NULL, content_type TEXT NOT NULL,
 size INTEGER NOT NULL, sha256 TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE message_threads (
 message_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE outreach_contacts (
 recipient TEXT PRIMARY KEY, company TEXT NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE outreach_events (
 id INTEGER PRIMARY KEY, recipient TEXT NOT NULL, draft_id TEXT, event TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE audit_events (
 id INTEGER PRIMARY KEY, event TEXT NOT NULL, target TEXT NOT NULL, metadata TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE blocklist (
 address TEXT PRIMARY KEY, reason TEXT NOT NULL, created_at INTEGER NOT NULL
);
PRAGMA user_version = 1;
