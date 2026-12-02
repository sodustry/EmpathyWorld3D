// データの保存期間（1か月ごとの更新がないとモデルを削除）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { runRetention } from '../src/retention.js';
import { modelIdFrom, startServer } from './helpers.js';

const DAY = 86400_000;
let ctx;
before(async () => {
  ctx = await startServer();
});
after(async () => {
  await ctx.close();
});

const user = (email) => ctx.db.prepare('SELECT * FROM users WHERE email = ?').get(email);
const run = (now) => runRetention({ ...ctx.app.locals, now, log: () => {} });
const setRenewed = (email, daysAgo) =>
  ctx.db.prepare('UPDATE users SET renewed_at = ?, retention_warned_at = NULL WHERE email = ?').run(new Date(Date.now() - daysAgo * DAY).toISOString(), email);

test('ログインすると更新され、期限は30日後になる', async () => {
  const c = ctx.client();
  await c.signup('ret-login@example.com');
  setRenewed('ret-login@example.com', 29);
  await c.postForm('/logout', {});
  await c.login('ret-login@example.com');
  assert.ok(Date.now() - Date.parse(user('ret-login@example.com').renewed_at) < 60_000);
  assert.match((await c.getText('/me/models')).text, /次の期限/);
});

test('ログインしたまま使っていても更新される（1日1回）', async () => {
  const c = ctx.client();
  await c.signup('ret-session@example.com');
  setRenewed('ret-session@example.com', 10);
  await c.get('/');
  assert.ok(Date.now() - Date.parse(user('ret-session@example.com').renewed_at) < 60_000);
});

test('期限の7日前に1度だけ予告メールを送る', async () => {
  const c = ctx.client();
  await c.signup('ret-warn@example.com', '予告テスト');
  await c.upload({ title: '予告対象' });
  setRenewed('ret-warn@example.com', 24); // 期限まで残り6日
  ctx.mails.length = 0;
  let r = await run(Date.now());
  const mails = ctx.mails.filter((m) => m.to === 'ret-warn@example.com');
  assert.equal(mails.length, 1);
  assert.match(mails[0].subject, /あと7日で/);
  assert.match(mails[0].text, /1 件が削除されます/);
  r = await run(Date.now());
  assert.equal(ctx.mails.filter((m) => m.to === 'ret-warn@example.com').length, 1);
  assert.equal(r.deletedModels, 0);
});

test('期限を過ぎたらモデルとファイルを削除し、アカウントは残す', async () => {
  const c = ctx.client();
  await c.signup('ret-delete@example.com');
  const id = modelIdFrom(await c.upload({ title: '期限切れモデル' }));
  const stored = ctx.db.prepare('SELECT stored_name FROM models WHERE id = ?').get(id).stored_name;
  setRenewed('ret-delete@example.com', 31);
  const r = await run(Date.now());
  assert.ok(r.deletedModels >= 1);
  assert.ok(ctx.db.prepare('SELECT deleted_at FROM models WHERE id = ?').get(id).deleted_at);
  assert.equal(fs.existsSync(path.join(ctx.config.uploadDir, 'models', stored)), false);
  assert.equal(user('ret-delete@example.com').status, 'active');
  assert.equal((await ctx.client().get(`/models/${id}`)).status, 404);
  assert.ok(ctx.db.prepare("SELECT 1 FROM audit_logs WHERE action = 'system.retention_delete' AND target_id = ?").get(user('ret-delete@example.com').id));
});

test('期限内の人・モデルのない人には何もしない', async () => {
  const c = ctx.client();
  await c.signup('ret-ok@example.com');
  const id = modelIdFrom(await c.upload({ title: '期限内モデル' }));
  await ctx.client().signup('ret-empty@example.com');
  setRenewed('ret-empty@example.com', 60);
  ctx.mails.length = 0;
  await run(Date.now());
  assert.equal(ctx.db.prepare('SELECT deleted_at FROM models WHERE id = ?').get(id).deleted_at, null);
  assert.equal(ctx.mails.filter((m) => m.to === 'ret-empty@example.com').length, 0);
});

test('規約・プライバシーポリシーに保存期間の決まりを表示する', async () => {
  assert.match((await ctx.client().getText('/terms')).text, /30日に1回以上ログイン/);
  assert.match((await ctx.client().getText('/privacy')).text, /30日に1回以上のログイン/);
});
