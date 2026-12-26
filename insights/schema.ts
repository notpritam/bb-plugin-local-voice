import type Database from "better-sqlite3";

export const SCHEMA_VERSION = 4;

const DDL = `
CREATE TABLE IF NOT EXISTS clips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  day TEXT NOT NULL,
  surface TEXT NOT NULL,
  language TEXT,
  duration_ms INTEGER NOT NULL,
  raw_text TEXT NOT NULL,
  text TEXT NOT NULL,
  raw_words INTEGER NOT NULL,
  words INTEGER NOT NULL,
  fixes INTEGER NOT NULL,
  fillers INTEGER NOT NULL,
  translated INTEGER NOT NULL,
  polished INTEGER NOT NULL,
  asr_ms INTEGER,
  polish_ms INTEGER,
  engine TEXT NOT NULL,
  model TEXT NOT NULL,
  category TEXT
);
CREATE INDEX IF NOT EXISTS clips_day ON clips(day);
CREATE INDEX IF NOT EXISTS clips_at ON clips(at);
CREATE INDEX IF NOT EXISTS clips_uncategorized ON clips(at) WHERE category IS NULL;
CREATE TABLE IF NOT EXISTS profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generated_at INTEGER NOT NULL,
  words_at INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  catchphrase TEXT NOT NULL,
  peak_title TEXT NOT NULL,
  peak_description TEXT NOT NULL,
  most_used_word TEXT,
  most_corrected_word TEXT
);
CREATE TABLE IF NOT EXISTS lb_members (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  ip_hash TEXT
);
CREATE TABLE IF NOT EXISTS lb_daily (
  member_id TEXT NOT NULL,
  day TEXT NOT NULL,
  words INTEGER NOT NULL,
  clips INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, day)
);
`;

const DDL_V2 = `
CREATE TABLE IF NOT EXISTS lb_invites (
  code TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  max_uses INTEGER NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS lb_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  member_id TEXT,
  ip_hash TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS lb_events_at ON lb_events(at);
`;

// v3: recordings are rows from the moment they start; the audio is kept beside them.
const DDL_V3 = `
CREATE TABLE IF NOT EXISTS clip_audio (
  clip_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  data BLOB NOT NULL,
  bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (clip_id, seq)
);
`;
const V3_COLUMNS: [string, string][] = [
  ["status", "TEXT NOT NULL DEFAULT 'done'"],
  ["error", "TEXT"],
  ["mime", "TEXT"],
  ["attempts", "INTEGER NOT NULL DEFAULT 1"],
  ["uid", "TEXT"],
];

// v4: slices arrive in any order and more than once, a recording counts as saved once its hash checks out,
// transcription is a job beside it, and every engine's text is kept.
const V4_COLUMNS: [string, string][] = [
  ["last_chunk_at", "INTEGER"],
  ["ended_at", "INTEGER"],
  ["end_reason", "TEXT"],
  ["sha256", "TEXT"],
  ["saved_at", "INTEGER"],
  ["note", "TEXT"],
  ["job", "TEXT"],
  ["job_at", "INTEGER"],
  ["tries", "INTEGER NOT NULL DEFAULT 0"],
  ["next_try_at", "INTEGER"],
  ["delivered_at", "INTEGER"],
];
const DDL_V4 = `
CREATE TABLE IF NOT EXISTS clip_texts (
  clip_id INTEGER NOT NULL,
  engine TEXT NOT NULL,
  at INTEGER NOT NULL,
  model TEXT NOT NULL,
  language TEXT,
  duration_ms INTEGER NOT NULL,
  raw_text TEXT NOT NULL,
  text TEXT NOT NULL,
  translated INTEGER NOT NULL,
  polished INTEGER NOT NULL,
  asr_ms INTEGER,
  polish_ms INTEGER,
  note TEXT,
  PRIMARY KEY (clip_id, engine)
);
CREATE INDEX IF NOT EXISTS clips_sha256 ON clips(sha256) WHERE sha256 IS NOT NULL;
CREATE INDEX IF NOT EXISTS clips_job ON clips(job) WHERE job IS NOT NULL;
`;

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return (db.pragma(`table_info(${table})`) as { name: string }[]).some((c) => c.name === column);
}

export function migrate(db: Database.Database): void {
  const version = db.pragma("user_version", { simple: true }) as number;
  if (version >= SCHEMA_VERSION) return;
  db.exec(DDL);
  db.exec(DDL_V2);
  if (!hasColumn(db, "lb_members", "invite_code")) db.exec("ALTER TABLE lb_members ADD COLUMN invite_code TEXT");
  db.exec(DDL_V3);
  for (const [column, type] of V3_COLUMNS) {
    if (!hasColumn(db, "clips", column)) db.exec(`ALTER TABLE clips ADD COLUMN ${column} ${type}`);
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS clips_uid ON clips(uid) WHERE uid IS NOT NULL");
  db.exec("CREATE INDEX IF NOT EXISTS clips_status ON clips(status)");
  if (version < 4) {
    for (const [column, type] of V4_COLUMNS) {
      if (!hasColumn(db, "clips", column)) db.exec(`ALTER TABLE clips ADD COLUMN ${column} ${type}`);
    }
    db.exec(DDL_V4);
    // What came before is finished business: nothing to upload, nothing to offer again.
    db.exec("UPDATE clips SET saved_at = at, delivered_at = at, end_reason = 'stopped' WHERE status IN ('done', 'failed') AND saved_at IS NULL");
    db.exec(`INSERT OR IGNORE INTO clip_texts (clip_id, engine, at, model, language, duration_ms, raw_text, text, translated, polished, asr_ms, polish_ms, note)
      SELECT id, engine, at, model, language, duration_ms, raw_text, text, translated, polished, asr_ms, polish_ms, NULL FROM clips WHERE status = 'done' AND engine IN ('scribe', 'whisper')`);
  }
  db.pragma(`user_version = ${SCHEMA_VERSION}`);
}
