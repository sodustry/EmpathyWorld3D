import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

// new_email: メールアドレス変更（email_change）のときの変更先アドレス
const EMAIL_TOKENS_TABLE = `CREATE TABLE IF NOT EXISTS email_tokens (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose     TEXT NOT NULL CHECK (purpose IN ('verify', 'reset', 'email_change')),
  token_hash  TEXT NOT NULL UNIQUE,
  new_email   TEXT,
  expires_at  TEXT NOT NULL,
  used_at     TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  bio           TEXT NOT NULL DEFAULT '',
  website       TEXT NOT NULL DEFAULT '',
  role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'restricted', 'suspended')),
  status_reason TEXT NOT NULL DEFAULT '',
  email_verified_at TEXT,
  notify_reports INTEGER NOT NULL DEFAULT 1,
  totp_secret   TEXT,
  totp_pending_secret TEXT,
  totp_enabled_at TEXT,
  totp_last_step INTEGER NOT NULL DEFAULT 0,
  renewed_at    TEXT,
  retention_warned_at TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     INTEGER REFERENCES users(id) ON DELETE CASCADE,
  csrf_token  TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS models (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         INTEGER NOT NULL REFERENCES users(id),
  title           TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  category        TEXT NOT NULL,
  license         TEXT NOT NULL,
  file_name       TEXT NOT NULL,
  stored_name     TEXT,
  file_format     TEXT NOT NULL,
  file_size       INTEGER NOT NULL,
  thumbnail_name  TEXT,
  thumbnail_auto  INTEGER NOT NULL DEFAULT 0,
  thumbnail_failed_at TEXT,
  visibility      TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('public', 'private')),
  moderation      TEXT NOT NULL DEFAULT 'ok' CHECK (moderation IN ('ok', 'hidden')),
  moderation_note TEXT NOT NULL DEFAULT '',
  rights_confirmed_at TEXT,
  deleted_at      TEXT,
  download_count  INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_models_user ON models(user_id);
CREATE INDEX IF NOT EXISTS idx_models_listing ON models(visibility, moderation, deleted_at, created_at);

CREATE TABLE IF NOT EXISTS model_tags (
  model_id INTEGER NOT NULL REFERENCES models(id) ON DELETE CASCADE,
  tag      TEXT NOT NULL,
  PRIMARY KEY (model_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_model_tags_tag ON model_tags(tag);

CREATE TABLE IF NOT EXISTS reports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  model_id    INTEGER NOT NULL REFERENCES models(id),
  reporter_id INTEGER REFERENCES users(id),
  reason      TEXT NOT NULL,
  details     TEXT NOT NULL DEFAULT '',
  contact     TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  resolution  TEXT NOT NULL DEFAULT '',
  handled_by  INTEGER REFERENCES users(id),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  handled_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, created_at);

CREATE TABLE IF NOT EXISTS audit_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id    INTEGER REFERENCES users(id),
  action      TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id   INTEGER,
  detail      TEXT NOT NULL DEFAULT '{}',
  ip          TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sender_id  INTEGER REFERENCES users(id),
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,
  read_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id, created_at);

-- メール確認・パスワード再設定・メールアドレス変更用のワンタイムトークン（ハッシュのみ保存）
${EMAIL_TOKENS_TABLE}
CREATE INDEX IF NOT EXISTS idx_email_tokens_user ON email_tokens(user_id, purpose);

-- 2段階認証の予備コード（ハッシュのみ保存）
CREATE TABLE IF NOT EXISTS recovery_codes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,
  used_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_recovery_codes_user ON recovery_codes(user_id);

-- パスワード確認後、2段階認証のコード入力を待っているログイン
CREATE TABLE IF NOT EXISTS login_challenges (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  next_url   TEXT NOT NULL DEFAULT '/',
  attempts   INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL
);

-- エラーの記録（同じエラーは 1 行にまとめて回数を数える）
CREATE TABLE IF NOT EXISTS error_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint TEXT NOT NULL UNIQUE,
  source      TEXT NOT NULL CHECK (source IN ('server', 'client', 'job')),
  message     TEXT NOT NULL,
  stack       TEXT NOT NULL DEFAULT '',
  path        TEXT NOT NULL DEFAULT '',
  count       INTEGER NOT NULL DEFAULT 1,
  first_seen  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_seen   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_error_logs_last ON error_logs(resolved_at, last_seen);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const PLAINTEXT_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

function quoteKey(key) {
  return `'${String(key).replaceAll("'", "''")}'`;
}

/** 旧名（FreeWorld3D）時代の DB ファイル（freeworld3d.db）があれば、新しい名前に移す。 */
function renameLegacyDatabase(dbPath) {
  if (path.basename(dbPath) !== 'empathyworld3d.db' || fs.existsSync(dbPath)) return;
  const legacy = path.join(path.dirname(dbPath), 'freeworld3d.db');
  if (!fs.existsSync(legacy)) return;
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(legacy + suffix)) fs.renameSync(legacy + suffix, dbPath + suffix);
  }
  console.log(`旧名のデータベースを ${path.basename(dbPath)} に移しました。`);
}

/** 暗号化されていない（従来の）SQLite ファイルか。 */
export function isPlaintextDatabase(dbPath) {
  if (!fs.existsSync(dbPath) || fs.statSync(dbPath).size < PLAINTEXT_HEADER.length) return false;
  const fd = fs.openSync(dbPath, 'r');
  try {
    const head = Buffer.alloc(PLAINTEXT_HEADER.length);
    fs.readSync(fd, head, 0, head.length, 0);
    return head.equals(PLAINTEXT_HEADER);
  } finally {
    fs.closeSync(fd);
  }
}

/** 暗号化前の DB をその場で暗号化する。 */
function encryptExistingDatabase(dbPath, key) {
  const db = new Database(dbPath);
  try {
    db.pragma('journal_mode = DELETE'); // WAL の内容を本体に書き戻してから暗号化する
    db.pragma(`rekey = ${quoteKey(key)}`);
  } finally {
    db.close();
  }
}

/**
 * データベースを開く。ファイル全体を暗号化する（SQLite3 Multiple Ciphers, ChaCha20-Poly1305）。
 * 暗号化キーがないと中身（メールアドレスなどの会員情報）を読めない。
 */
export function openDatabase(dbPath, key) {
  if (!key) throw new Error('データベースの暗号化キーが指定されていません。');
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  if (dbPath !== ':memory:') renameLegacyDatabase(dbPath);
  if (dbPath !== ':memory:' && isPlaintextDatabase(dbPath)) {
    encryptExistingDatabase(dbPath, key);
    console.log(`暗号化されていなかったデータベースを暗号化しました: ${dbPath}`);
  }
  const db = new Database(dbPath);
  db.pragma(`key = ${quoteKey(key)}`);
  try {
    db.prepare('SELECT COUNT(*) FROM sqlite_master').get();
  } catch (err) {
    db.close();
    if (err.code === 'SQLITE_NOTADB') {
      throw new Error('データベースの暗号化キーが正しくありません（DB_ENCRYPTION_KEY を確認してください）。');
    }
    throw err;
  }
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  migrateBeforeSchema(db);
  db.exec(SCHEMA);
  return db;
}

/** 既存のデータベースに、後から追加した列を足す。 */
function migrateBeforeSchema(db) {
  const hasUsers = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
  if (!hasUsers) return;
  const columns = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!columns.includes('email_verified_at')) {
    db.exec('ALTER TABLE users ADD COLUMN email_verified_at TEXT');
    // メール確認機能の導入前に登録済みのアカウントは確認済みとして扱う
    const since = columns.includes('created_at') ? 'created_at' : "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
    db.exec(`UPDATE users SET email_verified_at = ${since} WHERE email_verified_at IS NULL`);
  }
  if (!columns.includes('renewed_at')) {
    // 月ごとの更新（期限内にログイン・利用がないとモデルを削除）。導入時点の利用者には丸1か月の猶予を与える
    db.exec('ALTER TABLE users ADD COLUMN renewed_at TEXT');
    db.exec('ALTER TABLE users ADD COLUMN retention_warned_at TEXT');
    db.exec("UPDATE users SET renewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')");
  }
  if (!columns.includes('totp_secret')) {
    // 2段階認証
    db.exec('ALTER TABLE users ADD COLUMN totp_secret TEXT');
    db.exec('ALTER TABLE users ADD COLUMN totp_pending_secret TEXT');
    db.exec('ALTER TABLE users ADD COLUMN totp_enabled_at TEXT');
    db.exec('ALTER TABLE users ADD COLUMN totp_last_step INTEGER NOT NULL DEFAULT 0');
  }
  if (!columns.includes('notify_reports')) {
    // 運営者が通報通知メールを受け取るか（既定は受け取る）
    db.exec('ALTER TABLE users ADD COLUMN notify_reports INTEGER NOT NULL DEFAULT 1');
  }
  const modelColumns = db.prepare('PRAGMA table_info(models)').all().map((c) => c.name);
  if (modelColumns.length && !modelColumns.includes('thumbnail_auto')) {
    // サムネイルの自動作成: 自動で作ったものか / 作れなかった日時
    db.exec('ALTER TABLE models ADD COLUMN thumbnail_auto INTEGER NOT NULL DEFAULT 0');
    db.exec('ALTER TABLE models ADD COLUMN thumbnail_failed_at TEXT');
  }
  if (modelColumns.length) {
    // 旧名時代の独自ライセンスの ID を新しい ID に置き換える
    db.prepare("UPDATE models SET license = 'EW3D-FREE-USE' WHERE license = 'FW3D-FREE-USE'").run();
  }
  migrateEmailTokens(db);
}

/**
 * email_tokens に「メールアドレス変更」用の種類と new_email 列を足す。
 * SQLite は CHECK 制約を変更できないため、表を作り直して既存のトークンを移す。
 */
function migrateEmailTokens(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'email_tokens'").get();
  if (!row || row.sql.includes('email_change')) return;
  transaction(db, () => {
    db.exec('ALTER TABLE email_tokens RENAME TO email_tokens_old');
    db.exec('DROP INDEX IF EXISTS idx_email_tokens_user');
    db.exec(EMAIL_TOKENS_TABLE);
    db.exec(`INSERT INTO email_tokens (id, user_id, purpose, token_hash, expires_at, used_at, created_at)
             SELECT id, user_id, purpose, token_hash, expires_at, used_at, created_at FROM email_tokens_old`);
    db.exec('DROP TABLE email_tokens_old');
  });
}

/** BEGIN/COMMIT で fn を囲む。例外時はロールバックする。 */
export function transaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getSetting(db, key, fallback = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(db, key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}
