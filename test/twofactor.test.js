// 2段階認証
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { base32Decode, base32Encode, currentStep, totpCode, verifyTotp } from '../src/totp.js';
import { startServer } from './helpers.js';

describe('ワンタイムパスワード（RFC 6238）', () => {
  // RFC 6238 付録 B のテストベクトル（SHA-1、8桁のうち下6桁）
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  for (const [t, expected] of [
    [59, '287082'],
    [1111111109, '081804'],
    [1234567890, '005924'],
    [2000000000, '279037'],
  ]) {
    test(`T=${t} のコードが ${expected}`, () => {
      assert.equal(totpCode(secret, Math.floor(t / 30)), expected);
    });
  }

  test('base32 の変換が元に戻る', () => {
    const buf = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255, 7]);
    assert.deepEqual(base32Decode(base32Encode(buf)), buf);
  });

  test('前後30秒まで認め、使ったコードの使い回しは認めない', () => {
    const now = 1_800_000_000_000;
    const step = currentStep(now);
    assert.equal(verifyTotp(secret, totpCode(secret, step - 1), { now }), step - 1);
    assert.equal(verifyTotp(secret, totpCode(secret, step + 1), { now }), step + 1);
    assert.equal(verifyTotp(secret, totpCode(secret, step + 2), { now }), null);
    assert.equal(verifyTotp(secret, totpCode(secret, step), { now, lastStep: step }), null);
    assert.equal(verifyTotp(secret, '12345', { now }), null);
    assert.equal(verifyTotp(secret, 'abcdef', { now }), null);
  });
});

describe('設定とログイン', () => {
  let ctx;
  before(async () => {
    ctx = await startServer({ requireAdmin2fa: true });
  });
  after(async () => {
    await ctx.close();
  });

  const user = (email) => ctx.db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  // 有効化に使った区切りと重ならないよう、次の区切りのコードを使う（前後30秒の範囲内）
  const nextCode = (secret, offset = 1) => totpCode(secret, currentStep() + offset);

  /** 2段階認証を有効にして、予備コードを返す。 */
  async function enable(c, email, password = 'password123') {
    await c.getText('/settings/2fa');
    const secret = user(email).totp_pending_secret;
    const res = await c.postForm('/settings/2fa/enable', { code: totpCode(secret, currentStep()), password }, { page: '/settings/2fa' });
    assert.equal(res.status, 200);
    const html = await res.text();
    const codes = [...html.matchAll(/<code>([a-z0-9]{4}-[a-z0-9]{4})<\/code>/g)].map((m) => m[1]);
    assert.equal(codes.length, 10);
    return { secret, codes };
  }

  async function loginWithPassword(email, password = 'password123') {
    const c = ctx.client();
    const res = await c.login(email, password);
    return { c, res };
  }

  test('QR コードを表示し、正しいコードとパスワードで有効になる', async () => {
    const c = ctx.client();
    await c.signup('mfa1@example.com');
    const page = await c.getText('/settings/2fa');
    assert.match(page.text, /<svg/);
    const secret = user('mfa1@example.com').totp_pending_secret;
    assert.ok(secret);

    let res = await c.postForm('/settings/2fa/enable', { code: '000000', password: 'password123' }, { page: '/settings/2fa' });
    assert.equal(res.status, 400);
    res = await c.postForm('/settings/2fa/enable', { code: totpCode(secret, currentStep()), password: 'wrong-password' }, { page: '/settings/2fa' });
    assert.equal(res.status, 400);
    assert.equal(user('mfa1@example.com').totp_enabled_at, null);

    const { codes } = await enable(c, 'mfa1@example.com');
    assert.ok(user('mfa1@example.com').totp_enabled_at);
    assert.equal(user('mfa1@example.com').totp_pending_secret, null);
    assert.match(ctx.mails.at(-1).subject, /2段階認証を有効にしました/);
    // 予備コードはハッシュだけ保存する
    const stored = ctx.db.prepare('SELECT code_hash FROM recovery_codes WHERE user_id = ?').all(user('mfa1@example.com').id);
    assert.equal(stored.length, 10);
    assert.ok(stored.every((r) => !codes.includes(r.code_hash)));
    // 秘密鍵は画面に出さない
    assert.doesNotMatch((await c.getText('/settings')).text, new RegExp(user('mfa1@example.com').totp_secret));
  });

  test('ログインはパスワードの後にコードが必要で、コードが合うまではログインしない', async () => {
    const c0 = ctx.client();
    await c0.signup('mfa2@example.com');
    const { secret } = await enable(c0, 'mfa2@example.com');

    const { c, res } = await loginWithPassword('mfa2@example.com');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/login/2fa');
    assert.equal((await c.get('/settings')).status, 302); // まだログインしていない

    let r = await c.postForm('/login/2fa', { code: '000000' }, { page: '/login/2fa' });
    assert.equal(r.status, 401);
    r = await c.postForm('/login/2fa', { code: nextCode(secret) }, { page: '/login/2fa' });
    assert.equal(r.status, 302);
    assert.equal((await c.get('/settings')).status, 200);

    // 同じコードはもう使えない
    const second = await loginWithPassword('mfa2@example.com');
    r = await second.c.postForm('/login/2fa', { code: nextCode(secret) }, { page: '/login/2fa' });
    assert.equal(r.status, 401);
  });

  test('予備コードでログインでき、同じ予備コードは2度使えない', async () => {
    const c0 = ctx.client();
    await c0.signup('mfa3@example.com');
    const { codes } = await enable(c0, 'mfa3@example.com');

    const first = await loginWithPassword('mfa3@example.com');
    let r = await first.c.postForm('/login/2fa', { code: codes[0].toUpperCase() }, { page: '/login/2fa' });
    assert.equal(r.status, 302);
    assert.equal((await first.c.get('/settings')).status, 200);

    const second = await loginWithPassword('mfa3@example.com');
    r = await second.c.postForm('/login/2fa', { code: codes[0] }, { page: '/login/2fa' });
    assert.equal(r.status, 401);
  });

  test('5回続けて間違えると、ログインをやり直す', async () => {
    const c0 = ctx.client();
    await c0.signup('mfa4@example.com');
    const { secret } = await enable(c0, 'mfa4@example.com');
    const { c } = await loginWithPassword('mfa4@example.com');
    for (let i = 0; i < 4; i++) assert.equal((await c.postForm('/login/2fa', { code: '111111' }, { page: '/login/2fa' })).status, 401);
    const last = await c.postForm('/login/2fa', { code: '111111' }, { page: '/login/2fa' });
    assert.equal(last.status, 302);
    assert.equal(last.headers.get('location'), '/login');
    // 正しいコードでも、やり直すまでは通らない
    const after5 = await c.postForm('/login/2fa', { code: nextCode(secret) }, { page: '/login' });
    assert.equal(after5.headers.get('location'), '/login');
  });

  test('コード入力の有効期限（10分）を過ぎたらやり直す', async () => {
    const c0 = ctx.client();
    await c0.signup('mfa5@example.com');
    const { secret } = await enable(c0, 'mfa5@example.com');
    const { c } = await loginWithPassword('mfa5@example.com');
    ctx.db.prepare("UPDATE login_challenges SET expires_at = '2000-01-01T00:00:00.000Z'").run();
    const r = await c.postForm('/login/2fa', { code: nextCode(secret) }, { page: '/login' });
    assert.equal(r.headers.get('location'), '/login');
  });

  test('パスワードを再設定しても、2段階認証は外れない', async () => {
    const c0 = ctx.client();
    await c0.signup('mfa6@example.com');
    await enable(c0, 'mfa6@example.com');
    const g = ctx.client();
    await g.postForm('/forgot-password', { email: 'mfa6@example.com' });
    const link = g.linkFromMail('mfa6@example.com', '/reset-password?token=');
    const token = decodeURIComponent(link.split('token=')[1]);
    await g.postForm('/reset-password', { token, password: 'new-password-6', password_confirm: 'new-password-6' }, { page: link });
    const { res } = await loginWithPassword('mfa6@example.com', 'new-password-6');
    assert.equal(res.headers.get('location'), '/login/2fa');
  });

  test('解除にはパスワードとコードが必要', async () => {
    const c = ctx.client();
    await c.signup('mfa7@example.com');
    const { secret } = await enable(c, 'mfa7@example.com');
    let r = await c.postForm('/settings/2fa/disable', { password: 'password123', code: '000000' }, { page: '/settings/2fa' });
    assert.equal(r.status, 400);
    r = await c.postForm('/settings/2fa/disable', { password: 'password123', code: nextCode(secret) }, { page: '/settings/2fa' });
    assert.equal(r.status, 302);
    assert.equal(user('mfa7@example.com').totp_enabled_at, null);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ?').get(user('mfa7@example.com').id).n, 0);
  });

  test('予備コードを作り直すと、前の予備コードは使えない', async () => {
    const c = ctx.client();
    await c.signup('mfa8@example.com');
    const { secret, codes } = await enable(c, 'mfa8@example.com');
    const r = await c.postForm('/settings/2fa/recovery-codes', { password: 'password123', code: nextCode(secret) }, { page: '/settings/2fa' });
    assert.equal(r.status, 200);
    const { c: c2 } = await loginWithPassword('mfa8@example.com');
    assert.equal((await c2.postForm('/login/2fa', { code: codes[1] }, { page: '/login/2fa' })).status, 401);
  });

  test('運営者は2段階認証を設定するまで運営メニューを使えない', async () => {
    const admin = ctx.client();
    await admin.signup('mfa-admin@example.com');
    ctx.db.prepare("UPDATE users SET role = 'admin' WHERE email = 'mfa-admin@example.com'").run();
    const blocked = await admin.get('/admin');
    assert.equal(blocked.status, 302);
    assert.equal(blocked.headers.get('location'), '/settings/2fa');
    assert.match((await admin.getText('/settings/2fa')).text, /運営者のアカウントは、2段階認証を設定しないと/);
    await enable(admin, 'mfa-admin@example.com');
    assert.equal((await admin.get('/admin')).status, 200);
  });

  test('運営者は、本人確認のうえで他の人の2段階認証を解除できる', async () => {
    const admin = ctx.client();
    await admin.signup('mfa-admin2@example.com');
    ctx.db.prepare("UPDATE users SET role = 'admin' WHERE email = 'mfa-admin2@example.com'").run();
    await enable(admin, 'mfa-admin2@example.com');

    const target = ctx.client();
    await target.signup('mfa-lost@example.com');
    await enable(target, 'mfa-lost@example.com');
    const id = user('mfa-lost@example.com').id;
    const r = await admin.postForm(`/admin/users/${id}`, { reset_2fa: 'on', reason: '機種変更（本人確認済み）' }, { page: '/admin/users' });
    assert.equal(r.status, 302);
    assert.equal(user('mfa-lost@example.com').totp_enabled_at, null);
    assert.equal((await target.get('/settings')).status, 302); // ログイン中の端末もログアウトされる
    assert.match(ctx.mails.at(-1).subject, /2段階認証を解除しました/);
    assert.match(ctx.mails.at(-1).text, /運営により解除されました/);
    const { res } = await loginWithPassword('mfa-lost@example.com');
    assert.equal(res.headers.get('location'), '/');

    // 自分自身の分はこの方法では解除しない
    await admin.postForm(`/admin/users/${user('mfa-admin2@example.com').id}`, { reset_2fa: 'on' }, { page: '/admin/users' });
    assert.ok(user('mfa-admin2@example.com').totp_enabled_at);
  });
});
