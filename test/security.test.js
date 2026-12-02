// セキュリティ点検で見つかった点の再発防止
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { safeNext } from '../src/auth.js';
import { modelIdFrom, startServer } from './helpers.js';

let ctx;
before(async () => {
  ctx = await startServer();
});
after(async () => {
  await ctx.close();
});

test('戻り先は同じサイト内のパスだけ（別サイトへ飛ばされない）', () => {
  for (const ok of ['/', '/models/1', '/me/models?x=1', '/%5Cevil.example']) assert.equal(safeNext(ok), ok);
  for (const bad of ['//evil.example', '/\\evil.example', '/\\\\evil.example', '/\t/evil.example', '/\n/evil', 'https://evil.example', 'evil', '', null, undefined, 5]) {
    assert.equal(safeNext(bad), '/', JSON.stringify(bad));
  }
  assert.equal(safeNext('//evil.example', '/models/3'), '/models/3');
});

test('公開状態の切り替え後の戻り先にも、別サイトを指定できない', async () => {
  const c = ctx.client();
  await c.signup('sec-owner@example.com');
  const id = modelIdFrom(await c.upload({ title: '戻り先テスト' }));
  const r = await c.postForm(`/models/${id}/visibility`, { visibility: 'private', back: '/\\evil.example' }, { page: `/models/${id}` });
  assert.equal(r.headers.get('location'), `/models/${id}`);
  const ok = await c.postForm(`/models/${id}/visibility`, { visibility: 'public', back: '/me/models' }, { page: `/models/${id}` });
  assert.equal(ok.headers.get('location'), '/me/models');
});

test('パスワードを変えると、ほかの端末はログアウトされ、変えた端末はログインしたまま', async () => {
  const a = ctx.client();
  await a.signup('sec-pass@example.com');
  const b = ctx.client();
  assert.equal((await b.login('sec-pass@example.com')).status, 302);
  const r = await a.postForm('/settings/password', { current_password: 'password123', new_password: 'new-password-123' }, { page: '/settings' });
  assert.equal(r.status, 302);
  assert.equal((await a.get('/settings')).status, 200);
  assert.equal((await b.get('/settings')).status, 302);
});

test('ブラウザーのエラー報告は、種類が多すぎると新しいものを記録しない', async () => {
  const insert = ctx.db.prepare("INSERT INTO error_logs (fingerprint, source, message) VALUES (?, 'client', 'x')");
  for (let i = 0; i < 500; i++) insert.run(`fp-${i}`);
  await fetch(`${ctx.base}/errors/client`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: '上限を超えた報告' }),
  });
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM error_logs WHERE message = '上限を超えた報告'").get().n, 0);
});
