// メールアドレスの確認とパスワード再設定
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startServer } from './helpers.js';

let ctx;
before(async () => {
  ctx = await startServer({ baseUrl: 'https://empathyworld3d.test' });
});
after(async () => {
  await ctx.close();
});

const mailsTo = (to) => ctx.mails.filter((m) => m.to === to);
const userRow = (email) => ctx.db.prepare('SELECT * FROM users WHERE email = ?').get(email);

describe('メールアドレスの確認', () => {
  test('登録すると確認メールが届き、確認するまで投稿できない', async () => {
    const c = ctx.client();
    await c.signup('verify1@example.com', '確認テスト', 'password123', { verify: false });
    const mails = mailsTo('verify1@example.com');
    assert.equal(mails.length, 1);
    assert.match(mails[0].subject, /メールアドレスの確認/);
    assert.match(mails[0].text, /https:\/\/empathyworld3d\.test\/verify-email\?token=/);
    assert.equal(userRow('verify1@example.com').email_verified_at, null);

    // 未確認でもログイン・閲覧はできるが、投稿はできない
    const home = await c.getText('/');
    assert.match(home.text, /確認メールを再送/);
    const up = await c.getText('/upload');
    assert.equal(up.res.status, 403);
    assert.match(up.text, /メールアドレスの確認が必要です/);

    // リンクを開くと確認済みになり、投稿画面が開ける
    const v = await c.get(c.linkFromMail('verify1@example.com', '/verify-email?token='));
    assert.equal(v.status, 302);
    assert.ok(userRow('verify1@example.com').email_verified_at);
    assert.equal((await c.get('/upload')).status, 200);
    assert.doesNotMatch((await c.getText('/')).text, /確認メールを再送/);
  });

  test('確認リンクは1回しか使えず、不正なトークンは拒否される', async () => {
    const c = ctx.client();
    await c.signup('verify2@example.com', 'x', 'password123', { verify: false });
    const link = c.linkFromMail('verify2@example.com', '/verify-email?token=');
    assert.equal((await c.get(link)).status, 302);
    assert.equal((await c.get(link)).status, 400);
    assert.equal((await c.get('/verify-email?token=invalid-token-invalid-token')).status, 400);
  });

  test('期限切れの確認リンクは使えない', async () => {
    const c = ctx.client();
    await c.signup('verify3@example.com', 'x', 'password123', { verify: false });
    ctx.db.prepare("UPDATE email_tokens SET expires_at = '2000-01-01T00:00:00.000Z' WHERE purpose = 'verify'").run();
    assert.equal((await c.get(c.linkFromMail('verify3@example.com', '/verify-email?token='))).status, 400);
    assert.equal(userRow('verify3@example.com').email_verified_at, null);
  });

  test('確認メールを再送すると、古いリンクは無効になる', async () => {
    const c = ctx.client();
    await c.signup('verify4@example.com', 'x', 'password123', { verify: false });
    const oldLink = c.linkFromMail('verify4@example.com', '/verify-email?token=');
    const r = await c.postForm('/verify-email/resend', {});
    assert.equal(r.status, 302);
    assert.equal(mailsTo('verify4@example.com').length, 2);
    const newLink = c.linkFromMail('verify4@example.com', '/verify-email?token=');
    assert.notEqual(newLink, oldLink);
    assert.equal((await c.get(oldLink)).status, 400);
    assert.equal((await c.get(newLink)).status, 302);
  });

  test('ログインしていない人は再送できない', async () => {
    const res = await ctx.client().postForm('/verify-email/resend', {});
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /^\/login/);
  });
});

describe('パスワード再設定', () => {
  test('メールのリンクから再設定でき、古いパスワードとセッションは無効になる', async () => {
    const c = ctx.client();
    await c.signup('reset1@example.com', '再設定テスト', 'old-password-1');
    const otherDevice = ctx.client();
    assert.equal((await otherDevice.login('reset1@example.com', 'old-password-1')).status, 302);

    const guest = ctx.client();
    const req = await guest.postForm('/forgot-password', { email: 'reset1@example.com' });
    assert.equal(req.status, 200);
    assert.match(await req.text(), /リンクを送りました/);
    const link = guest.linkFromMail('reset1@example.com', '/reset-password?token=');
    assert.ok(link);
    assert.match(mailsTo('reset1@example.com').at(-1).text, /https:\/\/empathyworld3d\.test\/reset-password/);

    const form = await guest.getText(link);
    assert.equal(form.res.status, 200);
    const token = decodeURIComponent(link.split('token=')[1]);

    // 確認用が一致しないと設定できない
    let r = await guest.postForm('/reset-password', { token, password: 'new-password-1', password_confirm: 'different-1' }, { page: link });
    assert.equal(r.status, 400);
    assert.match(await r.text(), /一致しません/);

    r = await guest.postForm('/reset-password', { token, password: 'new-password-1', password_confirm: 'new-password-1' }, { page: link });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/login');

    assert.equal((await ctx.client().login('reset1@example.com', 'old-password-1')).status, 401);
    assert.equal((await ctx.client().login('reset1@example.com', 'new-password-1')).status, 302);
    // 他の端末のセッションは無効になる
    assert.equal((await otherDevice.get('/settings')).status, 302);
    // 変更通知メールが届く
    assert.match(mailsTo('reset1@example.com').at(-1).subject, /パスワードが変更されました/);
    // リンクは再利用できない
    assert.equal((await guest.get(link)).status, 400);
    r = await guest.postForm('/reset-password', { token, password: 'another-pass-1', password_confirm: 'another-pass-1' }, { page: '/login' });
    assert.equal(r.status, 400);
  });

  test('未登録のメールアドレスでも同じ表示になり、メールは送られない', async () => {
    const before = ctx.mails.length;
    const res = await ctx.client().postForm('/forgot-password', { email: 'nobody@example.com' });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /リンクを送りました/);
    assert.equal(ctx.mails.length, before);
  });

  test('期限切れの再設定リンクは使えない', async () => {
    const c = ctx.client();
    await c.signup('reset2@example.com', 'x', 'password123');
    await c.postForm('/forgot-password', { email: 'reset2@example.com' });
    const link = c.linkFromMail('reset2@example.com', '/reset-password?token=');
    ctx.db.prepare("UPDATE email_tokens SET expires_at = '2000-01-01T00:00:00.000Z' WHERE purpose = 'reset'").run();
    assert.equal((await c.get(link)).status, 400);
  });

  test('新しい再設定リンクを依頼すると、前のリンクは使えなくなる', async () => {
    const c = ctx.client();
    await c.signup('reset3@example.com', 'x', 'password123');
    await c.postForm('/forgot-password', { email: 'reset3@example.com' });
    const first = c.linkFromMail('reset3@example.com', '/reset-password?token=');
    await c.postForm('/forgot-password', { email: 'reset3@example.com' });
    const second = c.linkFromMail('reset3@example.com', '/reset-password?token=');
    assert.notEqual(first, second);
    assert.equal((await c.get(first)).status, 400);
    assert.equal((await c.get(second)).status, 200);
  });

  test('未確認のアカウントでも、パスワード再設定で確認済みになる', async () => {
    const c = ctx.client();
    await c.signup('reset4@example.com', 'x', 'password123', { verify: false });
    await c.postForm('/forgot-password', { email: 'reset4@example.com' });
    const link = c.linkFromMail('reset4@example.com', '/reset-password?token=');
    const token = decodeURIComponent(link.split('token=')[1]);
    await c.postForm('/reset-password', { token, password: 'new-password-4', password_confirm: 'new-password-4' }, { page: link });
    assert.ok(userRow('reset4@example.com').email_verified_at);
  });

  test('トークンは平文で保存されない', async () => {
    const c = ctx.client();
    await c.signup('reset5@example.com', 'x', 'password123');
    await c.postForm('/forgot-password', { email: 'reset5@example.com' });
    const token = decodeURIComponent(c.linkFromMail('reset5@example.com', '/reset-password?token=').split('token=')[1]);
    const rows = ctx.db.prepare('SELECT token_hash FROM email_tokens').all();
    assert.ok(rows.every((r) => r.token_hash !== token && /^[0-9a-f]{64}$/.test(r.token_hash)));
  });
});

test('メール確認機能の導入前からいるユーザーは確認済みとして扱われる', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { default: Database } = await import('better-sqlite3-multiple-ciphers');
  const { openDatabase } = await import('../src/db.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ew3d-mig-'));
  const dbPath = path.join(dir, 'old.db');
  const old = new Database(dbPath);
  old.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL, display_name TEXT NOT NULL, bio TEXT NOT NULL DEFAULT '', website TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'user', status TEXT NOT NULL DEFAULT 'active', status_reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT '2026-01-01', updated_at TEXT NOT NULL DEFAULT '2026-01-01')`);
  old.prepare("INSERT INTO users (email, password_hash, display_name) VALUES ('old@example.com', 'x', 'old')").run();
  old.close();
  const db = openDatabase(dbPath, 'migration-key-migration-key-12345');
  assert.equal(db.prepare('SELECT email_verified_at FROM users').get().email_verified_at, '2026-01-01');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
