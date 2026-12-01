// エラーと稼働状況の監視
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { setSetting } from '../src/db.js';
import { Monitor } from '../src/monitor.js';
import { startServer } from './helpers.js';

let ctx;
let admin;
before(async () => {
  ctx = await startServer({ adminNotifyEmails: ['ops@empathyworld3d.test'] });
  admin = ctx.client();
  await admin.signup('monitor-admin@example.com', '運営');
  ctx.db.prepare("UPDATE users SET role = 'admin' WHERE email = 'monitor-admin@example.com'").run();
});
after(async () => {
  await ctx.close();
});
beforeEach(() => {
  ctx.mails.length = 0;
});

const alerts = () => ctx.mails.filter((m) => /【監視】/.test(m.subject));
const errorRows = () => ctx.db.prepare('SELECT * FROM error_logs ORDER BY id').all();
const waitFor = async (fn, ms = 1000) => {
  const start = Date.now();
  while (!fn() && Date.now() - start < ms) await new Promise((r) => setTimeout(r, 20));
};

/** テスト用に、時刻・空き容量・Webhook を差し替えた監視を作る。 */
function makeMonitor({ statfs, webhook = '', fetchImpl } = {}) {
  return new Monitor({
    db: ctx.db,
    config: { ...ctx.config, alertWebhookUrl: webhook },
    mailer: ctx.app.locals.mailer,
    statfs: statfs ?? (() => ({ blocks: 1000, bsize: 1024 ** 2 * 10, bavail: 500 })),
    fetchImpl,
    log: () => {},
  });
}

describe('サーバーのエラー', () => {
  test('エラー画面を出し、記録して、運営者に1度だけ知らせる', async () => {
    const res = await ctx.client().get('/__test/error');
    assert.equal(res.status, 500);
    assert.match(await res.text(), /エラーが発生しました/);
    await waitFor(() => alerts().length >= 2);
    const rows = errorRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].message, 'テスト用のエラー');
    assert.equal(rows[0].path, 'GET /__test/error');
    assert.deepEqual(alerts().map((m) => m.to).sort(), ['monitor-admin@example.com', 'ops@empathyworld3d.test']);
    assert.match(alerts()[0].subject, /新しいエラーが発生しました/);
    assert.match(alerts()[0].text, /テスト用のエラー/);

    // 同じエラーが続いても 1 行にまとめ、通知は増えない
    ctx.mails.length = 0;
    await ctx.client().get('/__test/error');
    await ctx.client().get('/__test/error');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(errorRows()[0].count, 3);
    assert.equal(alerts().length, 0);
  });

  test('運営画面で一覧を見て、解決済みにできる。再発したらまた知らせる', async () => {
    const list = await admin.getText('/admin/errors');
    assert.match(list.text, /テスト用のエラー/);
    const id = errorRows()[0].id;
    assert.equal((await admin.postForm(`/admin/errors/${id}/resolve`, {}, { page: '/admin/errors' })).status, 302);
    assert.ok(errorRows()[0].resolved_at);
    assert.doesNotMatch((await admin.getText('/admin/errors')).text, /テスト用のエラー/);

    // 解決済みにした後に再発したら、1時間以内でもすぐ知らせる
    await ctx.client().get('/__test/error');
    await waitFor(() => alerts().length >= 1);
    assert.match(alerts()[0].subject, /再発しました/);
    assert.equal(errorRows()[0].resolved_at, null);
  });

  test('数字だけ違うエラーは同じものとしてまとめる', () => {
    const m = makeMonitor();
    const before = errorRows().length;
    m.recordError(new Error('モデル #12 の処理に失敗'), { notify: false });
    m.recordError(new Error('モデル #345 の処理に失敗'), { notify: false });
    assert.equal(errorRows().length, before + 1);
  });

  test('一般の会員はエラー画面・稼働状況を見られない', async () => {
    const user = ctx.client();
    await user.signup('monitor-user@example.com');
    assert.equal((await user.get('/admin/errors')).status, 403);
    assert.equal((await user.get('/admin/status')).status, 403);
  });
});

describe('ブラウザーのエラー', () => {
  test('受け取って記録するが、メールでは知らせない', async () => {
    const res = await fetch(`${ctx.base}/errors/client`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '3Dプレビュー（fbx）: Unexpected token', stack: 'at viewer.js:1:1', page: '/models/9' }),
    });
    assert.equal(res.status, 204);
    const row = ctx.db.prepare("SELECT * FROM error_logs WHERE source = 'client'").get();
    assert.match(row.message, /3Dプレビュー/);
    assert.equal(row.path, '/models/9');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(alerts().length, 0);
  });

  test('空の報告や大きすぎる報告は記録しない', async () => {
    const before = errorRows().length;
    await fetch(`${ctx.base}/errors/client`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const big = await fetch(`${ctx.base}/errors/client`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'x', stack: 'y'.repeat(50_000) }),
    });
    assert.equal(big.status, 413);
    assert.equal(errorRows().length, before);
  });
});

describe('稼働状況と定期点検', () => {
  test('/healthz は DB と空き容量を確かめる', async () => {
    const res = await fetch(`${ctx.base}/healthz`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, db: true, disk: true });
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });

  test('運営画面に稼働状況を表示する', async () => {
    await ctx.client().get('/');
    const { res, text } = await admin.getText('/admin/status');
    assert.equal(res.status, 200);
    assert.match(text, /エラー率/);
    assert.match(text, /保存領域の空き/);
    assert.match(text, /連続稼働時間/);
  });

  test('リクエスト数・エラー率・応答時間を集計する（静的ファイルは数えない）', () => {
    const m = makeMonitor();
    const now = Date.now();
    for (let i = 0; i < 18; i++) m.recordRequest(200, 10 + i, now);
    m.recordRequest(500, 100, now);
    m.recordRequest(503, 200, now);
    m.recordRequest(200, 5, now - 2 * 3600_000); // 1時間より前は数えない
    const s = m.stats(now);
    assert.equal(s.requests, 20);
    assert.equal(s.errors, 2);
    assert.equal(s.errorRate, 0.1);
    assert.ok(s.p95 >= 100);
  });

  test('空き容量が少ないと知らせ、同じ内容は6時間に1回まで', async () => {
    const m = makeMonitor({ statfs: () => ({ blocks: 1000, bsize: 1024 ** 2, bavail: 20 }) }); // 1GB 中 20MB 空き
    const now = Date.now();
    assert.deepEqual(await m.check(now), ['disk']);
    assert.equal(alerts().length, 2);
    assert.match(alerts()[0].subject, /空きが少なく/);
    ctx.mails.length = 0;
    await m.check(now + 3600_000);
    assert.equal(alerts().length, 0);
    await m.check(now + 7 * 3600_000);
    assert.equal(alerts().length, 2);
  });

  test('エラー率が高いと知らせる（件数が少ないときは知らせない）', async () => {
    const m = makeMonitor();
    const now = Date.now();
    for (let i = 0; i < 5; i++) m.recordRequest(500, 10, now);
    assert.deepEqual(await m.check(now), []);
    for (let i = 0; i < 20; i++) m.recordRequest(200, 10, now);
    assert.deepEqual(await m.check(now), ['error-rate']);
    assert.match(alerts()[0].subject, /エラーが多く発生/);
  });

  test('バックアップが36時間以上取れていなければ知らせる（起動直後は除く）', async () => {
    const m = makeMonitor();
    setSetting(ctx.db, 'backup_last_success', JSON.stringify({ at: new Date(Date.now() - 48 * 3600_000).toISOString() }));
    assert.deepEqual(await m.check(Date.now()), []); // 起動から36時間たっていない
    m.startedAt = Date.now() - 40 * 3600_000;
    assert.deepEqual(await m.check(Date.now()), ['backup']);
    setSetting(ctx.db, 'backup_last_success', JSON.stringify({ at: new Date().toISOString() }));
    const m2 = makeMonitor();
    m2.startedAt = Date.now() - 40 * 3600_000;
    assert.deepEqual(await m2.check(Date.now()), []);
  });

  test('Webhook（Slack / Discord）にも送れる', async () => {
    const calls = [];
    const m = makeMonitor({ webhook: 'https://hooks.example/abc', fetchImpl: async (url, opts) => calls.push({ url, body: JSON.parse(opts.body) }) });
    await m.alert('test-kind', 'テスト通知', ['本文です']);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://hooks.example/abc');
    assert.match(calls[0].body.text, /テスト通知/);
    assert.match(calls[0].body.content, /本文です/);
  });

  test('通知は全体でも1時間に10回まで', async () => {
    const m = makeMonitor();
    const now = Date.now();
    let sent = 0;
    for (let i = 0; i < 15; i++) if (await m.alert(`kind-${i}`, `通知${i}`, ['x'], { now })) sent++;
    assert.equal(sent, 10);
  });
});
