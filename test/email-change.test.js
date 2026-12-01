// メールアドレスの変更
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';
import { openDatabase } from '../src/db.js';
import { maskEmail } from '../src/mailer.js';
import { startServer } from './helpers.js';

let ctx;
before(async () => {
  ctx = await startServer({ baseUrl: 'https://empathyworld3d.test' });
});
after(async () => {
  await ctx.close();
});

const mailsTo = (to) => ctx.mails.filter((m) => m.to === to);
const emailOf = (id) => ctx.db.prepare('SELECT email FROM users WHERE id = ?').get(id).email;
const idOf = (email) => ctx.db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
const CHANGE = '/confirm-email-change?token=';

async function requestChange(c, newEmail, password = 'password123') {
  return c.postForm('/settings/email', { new_email: newEmail, password }, { page: '/settings' });
}

test('新しいアドレスで確認すると変更され、古いアドレスには通知が届く', async () => {
  const c = ctx.client();
  await c.signup('before@example.com', '変更テスト');
  const id = idOf('before@example.com');

  const res = await requestChange(c, 'after@example.com');
  assert.equal(res.status, 302);
  // 新しいアドレスに確認リンク、古いアドレスに手続きの通知
  assert.match(mailsTo('after@example.com').at(-1).text, /https:\/\/empathyworld3d\.test\/confirm-email-change\?token=/);
  const notice = mailsTo('before@example.com').at(-1);
  assert.match(notice.subject, /変更の手続きがありました/);
  assert.doesNotMatch(notice.text, /after@example\.com/); // 新しいアドレスは一部伏せる
  // 確認前は変わらず、古いアドレスでログインできる
  assert.equal(emailOf(id), 'before@example.com');
  assert.match((await c.getText('/settings')).text, /after@example\.com.*確認待ち/s);
  assert.equal((await ctx.client().login('before@example.com')).status, 302);

  const confirm = await c.get(c.linkFromMail('after@example.com', CHANGE));
  assert.equal(confirm.status, 302);
  assert.equal(confirm.headers.get('location'), '/settings');
  assert.equal(emailOf(id), 'after@example.com');
  assert.ok(ctx.db.prepare('SELECT email_verified_at FROM users WHERE id = ?').get(id).email_verified_at);
  assert.match(mailsTo('before@example.com').at(-1).subject, /メールアドレスが変更されました/);

  assert.equal((await ctx.client().login('before@example.com')).status, 401);
  assert.equal((await ctx.client().login('after@example.com')).status, 302);
  const log = ctx.db.prepare("SELECT detail FROM audit_logs WHERE action = 'user.email_change' AND target_id = ?").get(id);
  assert.deepEqual(JSON.parse(log.detail), { from: 'before@example.com', to: 'after@example.com' });
});

test('ログインしていない状態で確認リンクを開いても変更できる', async () => {
  const c = ctx.client();
  await c.signup('nolog-before@example.com');
  await requestChange(c, 'nolog-after@example.com');
  const link = c.linkFromMail('nolog-after@example.com', CHANGE);
  const res = await ctx.client().get(link);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/login');
  assert.ok(ctx.db.prepare('SELECT 1 FROM users WHERE email = ?').get('nolog-after@example.com'));
});

test('パスワードが違う・同じアドレス・使用中のアドレス・形式不正は受け付けない', async () => {
  const other = ctx.client();
  await other.signup('taken@example.com');
  const c = ctx.client();
  await c.signup('owner@example.com');
  const before = ctx.mails.length;

  for (const [email, password, pattern] of [
    ['new1@example.com', 'wrong-password', /パスワードが正しくありません/],
    ['owner@example.com', 'password123', /現在と同じ/],
    ['OWNER@example.com', 'password123', /現在と同じ/],
    ['taken@example.com', 'password123', /別のアカウントで使われています/],
    ['not-an-email', 'password123', /形式が正しくありません/],
  ]) {
    const res = await requestChange(c, email, password);
    assert.equal(res.status, 400, email);
    assert.match(await res.text(), pattern);
  }
  assert.equal(ctx.mails.length, before);
  assert.equal(emailOf(idOf('owner@example.com')), 'owner@example.com');
});

test('確認リンクは1回だけ・期限内だけ有効', async () => {
  const c = ctx.client();
  await c.signup('once@example.com');
  await requestChange(c, 'once-new@example.com');
  const link = c.linkFromMail('once-new@example.com', CHANGE);
  assert.equal((await c.get(link)).status, 302);
  assert.equal((await c.get(link)).status, 400);

  const d = ctx.client();
  await d.signup('expire@example.com');
  await requestChange(d, 'expire-new@example.com');
  ctx.db.prepare("UPDATE email_tokens SET expires_at = '2000-01-01T00:00:00.000Z' WHERE new_email = 'expire-new@example.com'").run();
  assert.equal((await d.get(d.linkFromMail('expire-new@example.com', CHANGE))).status, 400);
  assert.equal(emailOf(idOf('expire@example.com')), 'expire@example.com');
});

test('申請し直すと前のリンクは無効になり、取り消しもできる', async () => {
  const c = ctx.client();
  await c.signup('redo@example.com');
  await requestChange(c, 'redo-a@example.com');
  const first = c.linkFromMail('redo-a@example.com', CHANGE);
  await requestChange(c, 'redo-b@example.com');
  assert.equal((await c.get(first)).status, 400);
  assert.equal(emailOf(idOf('redo@example.com')), 'redo@example.com');

  const second = c.linkFromMail('redo-b@example.com', CHANGE);
  const cancel = await c.postForm('/settings/email/cancel', {}, { page: '/settings' });
  assert.equal(cancel.status, 302);
  assert.doesNotMatch((await c.getText('/settings')).text, /確認待ち/);
  assert.equal((await c.get(second)).status, 400);
  assert.equal(emailOf(idOf('redo@example.com')), 'redo@example.com');
});

test('確認までの間に別のアカウントがそのアドレスを使った場合は変更しない', async () => {
  const c = ctx.client();
  await c.signup('race@example.com');
  await requestChange(c, 'race-new@example.com');
  const link = c.linkFromMail('race-new@example.com', CHANGE);
  await ctx.client().signup('race-new@example.com');
  const res = await c.get(link);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /別のアカウントで使われました/);
  assert.equal(emailOf(idOf('race@example.com')), 'race@example.com');
});

test('変更すると、古いアドレスに送ったパスワード再設定リンクは使えなくなる', async () => {
  const c = ctx.client();
  await c.signup('reset-old@example.com');
  await c.postForm('/forgot-password', { email: 'reset-old@example.com' });
  const resetLink = c.linkFromMail('reset-old@example.com', '/reset-password?token=');
  assert.equal((await c.get(resetLink)).status, 200);
  await requestChange(c, 'reset-new@example.com');
  await c.get(c.linkFromMail('reset-new@example.com', CHANGE));
  assert.equal((await c.get(resetLink)).status, 400);
});

test('ログインしていなければ申請できない', async () => {
  const res = await ctx.client().postForm('/settings/email', { new_email: 'x@example.com', password: 'x' });
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /^\/login/);
});

test('通知メールでは新しいアドレスの一部を伏せる', () => {
  assert.equal(maskEmail('after@example.com'), 'af***@example.com');
  assert.equal(maskEmail('ab@example.com'), 'a***@example.com');
});

test('変更機能の導入前のトークン表は、既存のトークンを残したまま移行される', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ew3d-tok-'));
  const dbPath = path.join(dir, 'old.db');
  const key = 'token-migration-key-0123456789abcdef';
  const old = new Database(dbPath);
  old.pragma(`key = '${key}'`);
  old.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL, display_name TEXT NOT NULL, bio TEXT NOT NULL DEFAULT '', website TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'user', status TEXT NOT NULL DEFAULT 'active', status_reason TEXT NOT NULL DEFAULT '',
    email_verified_at TEXT, created_at TEXT NOT NULL DEFAULT '2026-01-01', updated_at TEXT NOT NULL DEFAULT '2026-01-01');
    CREATE TABLE email_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL CHECK (purpose IN ('verify', 'reset')), token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL,
      used_at TEXT, created_at TEXT NOT NULL DEFAULT '2026-01-01');
    CREATE INDEX idx_email_tokens_user ON email_tokens(user_id, purpose);
    INSERT INTO users (email, password_hash, display_name) VALUES ('m@example.com', 'x', 'm');
    INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at) VALUES (1, 'reset', 'abc', '2099-01-01');`);
  old.close();

  const db = openDatabase(dbPath, key);
  assert.equal(db.prepare('SELECT token_hash FROM email_tokens').get().token_hash, 'abc');
  db.prepare("INSERT INTO email_tokens (user_id, purpose, token_hash, new_email, expires_at) VALUES (1, 'email_change', 'def', 'n@example.com', '2099-01-01')").run();
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_email_tokens_user'").get());
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
