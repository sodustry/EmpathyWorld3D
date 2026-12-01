// 運営への通報通知
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { modelIdFrom, startServer } from './helpers.js';

let ctx;
let owner;
before(async () => {
  ctx = await startServer({ baseUrl: 'https://empathyworld3d.test', adminNotifyEmails: ['abuse@empathyworld3d.test'] });
  owner = ctx.client();
  await owner.signup('owner@example.com', '投稿者');
  for (const [email, name] of [
    ['admin-a@example.com', '運営A'],
    ['admin-b@example.com', '運営B'],
  ]) {
    await ctx.client().signup(email, name);
    ctx.db.prepare("UPDATE users SET role = 'admin' WHERE email = ?").run(email);
  }
});
after(async () => {
  await ctx.close();
});

const reportMails = () => ctx.mails.filter((m) => /新しい通報/.test(m.subject));

/** 通知は応答の後に送られるので、少し待つ。 */
async function waitForMails(count, timeoutMs = 2000) {
  const start = Date.now();
  while (reportMails().length < count && Date.now() - start < timeoutMs) await new Promise((r) => setTimeout(r, 20));
  return reportMails();
}

async function newModel(title) {
  return modelIdFrom(await owner.upload({ title }));
}

async function report(modelId, fields, client = ctx.client()) {
  const res = await client.postForm(`/models/${modelId}/report`, fields, { page: `/models/${modelId}` });
  assert.equal(res.status, 302);
  return ctx.db.prepare('SELECT id FROM reports WHERE model_id = ? ORDER BY id DESC').get(modelId).id;
}

test('通報が届くと、各運営者と共有の通知先にメールが1通ずつ届く', async () => {
  ctx.mails.length = 0;
  const id = await newModel('通知テストのモデル');
  const reportId = await report(id, { reason: 'inappropriate', details: '過度な表現があります', contact: 'reporter@example.org' });

  const mails = await waitForMails(3);
  assert.deepEqual(mails.map((m) => m.to).sort(), ['abuse@empathyworld3d.test', 'admin-a@example.com', 'admin-b@example.com']);
  const mail = mails[0];
  assert.match(mail.subject, /新しい通報: 通知テストのモデル/);
  assert.doesNotMatch(mail.subject, /至急/);
  assert.match(mail.text, new RegExp(`https://empathyworld3d\\.test/admin/reports/${reportId}`));
  assert.match(mail.text, /不適切な内容/);
  assert.match(mail.text, /過度な表現があります/);
  assert.match(mail.text, /未ログインの利用者/);
  // 通報者の連絡先そのものはメールに載せない
  assert.doesNotMatch(mail.text, /reporter@example\.org/);
  assert.match(mail.text, /連絡先の入力あり/);
  // 投稿者（一般ユーザー）には届かない
  assert.equal(ctx.mails.filter((m) => m.to === 'owner@example.com' && /新しい通報/.test(m.subject)).length, 0);
});

test('マルウェア・権利侵害の通報は件名に「至急」が付く', async () => {
  ctx.mails.length = 0;
  const id = await newModel('至急テスト');
  await report(id, { reason: 'malware' });
  const mails = await waitForMails(3);
  assert.ok(mails.every((m) => /【至急】/.test(m.subject)));
});

test('同じモデルへの通報が1時間以内に続いたら、2件目以降は通知しない', async () => {
  ctx.mails.length = 0;
  const id = await newModel('連続通報テスト');
  await report(id, { reason: 'spam' });
  await waitForMails(3);
  await report(id, { reason: 'spam' });
  await report(id, { reason: 'other' });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(reportMails().length, 3);

  // 前の通報が1時間以上前なら、また通知する
  ctx.db.prepare("UPDATE reports SET created_at = '2000-01-01T00:00:00.000Z' WHERE model_id = ?").run(id);
  await report(id, { reason: 'spam' });
  assert.equal((await waitForMails(6)).length, 6);
});

test('対応済みの通報しかなければ、新しい通報はまた通知する', async () => {
  ctx.mails.length = 0;
  const id = await newModel('対応済み後の通報');
  const first = await report(id, { reason: 'spam' });
  await waitForMails(3);
  ctx.db.prepare("UPDATE reports SET status = 'resolved' WHERE id = ?").run(first);
  await report(id, { reason: 'spam' });
  assert.equal((await waitForMails(6)).length, 6);
});

test('通知を止めた運営者には届かず、設定は運営者だけが変更できる', async () => {
  const adminA = ctx.client();
  assert.equal((await adminA.login('admin-a@example.com')).status, 302);
  const page = await adminA.getText('/settings');
  assert.match(page.text, /通報の通知（運営者）/);
  const res = await adminA.postForm('/settings/notifications', {}, { page: '/settings' });
  assert.equal(res.status, 302);
  assert.equal(ctx.db.prepare("SELECT notify_reports FROM users WHERE email = 'admin-a@example.com'").get().notify_reports, 0);

  ctx.mails.length = 0;
  const id = await newModel('受信停止テスト');
  await report(id, { reason: 'spam' }, owner);
  const mails = await waitForMails(2);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(reportMails().map((m) => m.to).sort(), ['abuse@empathyworld3d.test', 'admin-b@example.com']);
  assert.match(mails[0].text, /通報者: 投稿者/); // ログイン中の通報者は表示名を載せる

  // 一般ユーザーは設定できない・欄も表示されない
  assert.doesNotMatch((await owner.getText('/settings')).text, /通報の通知（運営者）/);
  assert.equal((await owner.postForm('/settings/notifications', { notify_reports: 'on' }, { page: '/settings' })).status, 403);

  await adminA.postForm('/settings/notifications', { notify_reports: 'on' }, { page: '/settings' });
  assert.equal(ctx.db.prepare("SELECT notify_reports FROM users WHERE email = 'admin-a@example.com'").get().notify_reports, 1);
});

test('メール送信に失敗しても通報は受け付けられる', async () => {
  const failing = await startServer({ mailTransport: { send: async () => { throw new Error('smtp down'); } } });
  try {
    const c = failing.client();
    // 登録時の確認メールも失敗するので、確認済みにしてから投稿する
    await c.signup('fail-owner@example.com', 'x', 'password123', { verify: false });
    failing.db.prepare("UPDATE users SET email_verified_at = '2026-01-01' WHERE email = 'fail-owner@example.com'").run();
    failing.db.prepare("UPDATE users SET role = 'admin' WHERE email = 'fail-owner@example.com'").run();
    const id = modelIdFrom(await c.upload({ title: '送信失敗テスト' }));
    const res = await failing.client().postForm(`/models/${id}/report`, { reason: 'spam' }, { page: `/models/${id}` });
    assert.equal(res.status, 302);
    assert.equal(failing.db.prepare('SELECT COUNT(*) AS n FROM reports').get().n, 1);
  } finally {
    await new Promise((r) => setTimeout(r, 50));
    await failing.close();
  }
});
