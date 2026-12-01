import crypto from 'node:crypto';
import { transaction } from './db.js';

/**
 * メール確認・パスワード再設定・メールアドレス変更用のワンタイムトークン。
 * DB にはハッシュだけを保存し、平文はメールのリンクにだけ載せる。
 */
export const TOKEN_TTL = {
  verify: 24 * 3600_000,
  reset: 3600_000,
  email_change: 24 * 3600_000,
};

const hash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

/** 新しいトークンを発行する。同じ用途の未使用トークンは無効にする。 */
export function issueToken(db, userId, purpose, { newEmail = null } = {}) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + TOKEN_TTL[purpose]).toISOString();
  transaction(db, () => {
    db.prepare('DELETE FROM email_tokens WHERE user_id = ? AND purpose = ? AND used_at IS NULL').run(userId, purpose);
    db.prepare('INSERT INTO email_tokens (user_id, purpose, token_hash, new_email, expires_at) VALUES (?, ?, ?, ?, ?)').run(
      userId,
      purpose,
      hash(token),
      newEmail,
      expires,
    );
  });
  return token;
}

/** 確認待ちのメールアドレス変更（あれば）を返す。 */
export function findPendingEmailChange(db, userId) {
  return (
    db
      .prepare(
        "SELECT new_email, expires_at FROM email_tokens WHERE user_id = ? AND purpose = 'email_change' AND used_at IS NULL AND expires_at > ? ORDER BY id DESC",
      )
      .get(userId, new Date().toISOString()) ?? null
  );
}

export function cancelPendingTokens(db, userId, purpose) {
  return db.prepare('DELETE FROM email_tokens WHERE user_id = ? AND purpose = ? AND used_at IS NULL').run(userId, purpose).changes;
}

/** 有効なトークンなら行を返す（使用済みにはしない）。 */
export function findValidToken(db, token, purpose) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const row = db
    .prepare('SELECT * FROM email_tokens WHERE token_hash = ? AND purpose = ? AND used_at IS NULL')
    .get(hash(token), purpose);
  if (!row || row.expires_at < new Date().toISOString()) return null;
  return row;
}

/** トークンを使用済みにして行を返す。無効なら null。 */
export function consumeTokenRow(db, token, purpose) {
  const row = findValidToken(db, token, purpose);
  if (!row) return null;
  const result = db
    .prepare("UPDATE email_tokens SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND used_at IS NULL")
    .run(row.id);
  return result.changes === 1 ? row : null;
}

/** トークンを使用済みにして user_id を返す。無効なら null。 */
export function consumeToken(db, token, purpose) {
  return consumeTokenRow(db, token, purpose)?.user_id ?? null;
}

export function cleanupExpiredTokens(db) {
  db.prepare('DELETE FROM email_tokens WHERE expires_at < ?').run(new Date(Date.now() - 7 * 86400_000).toISOString());
}
