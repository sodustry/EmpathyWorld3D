// HTTPS（リバースプロキシ経由の本番構成）
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { startServer } from './helpers.js';

describe('本番構成の HTTPS', () => {
  let ctx;
  before(async () => {
    ctx = await startServer({
      baseUrl: 'https://empathyworld3d.test',
      requireHttps: true,
      secureCookies: true,
      trustProxy: 'loopback',
    });
  });
  after(async () => {
    await ctx.close();
  });

  test('HTTP のリクエストは HTTPS にリダイレクトされる（メソッドも保持）', async () => {
    const get = await fetch(`${ctx.base}/models/1?x=1`, { redirect: 'manual' });
    assert.equal(get.status, 308);
    assert.equal(get.headers.get('location'), 'https://empathyworld3d.test/models/1?x=1');

    const post = await fetch(`${ctx.base}/login`, { method: 'POST', redirect: 'manual' });
    assert.equal(post.status, 308);
    assert.equal(post.headers.get('location'), 'https://empathyworld3d.test/login');
  });

  test('死活監視（/healthz）はリダイレクトしない', async () => {
    const res = await fetch(`${ctx.base}/healthz`, { redirect: 'manual' });
    assert.equal(res.status, 200);
  });

  test('プロキシが HTTPS で受けたリクエストは通常どおり表示され、HSTS と Secure Cookie が付く', async () => {
    const res = await fetch(`${ctx.base}/`, { redirect: 'manual', headers: { 'x-forwarded-proto': 'https' } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('strict-transport-security') ?? '', /max-age=\d+/);
    const cookies = res.headers.getSetCookie();
    assert.ok(cookies.length > 0);
    for (const c of cookies) assert.match(c, /;\s*Secure/i);
    assert.match(res.headers.get('content-security-policy') ?? '', /upgrade-insecure-requests/);
  });

  test('信頼していない経路からの X-Forwarded-Proto は無視される', async () => {
    const strict = await startServer({ baseUrl: 'https://empathyworld3d.test', requireHttps: true, trustProxy: '' });
    try {
      const res = await fetch(`${strict.base}/`, { redirect: 'manual', headers: { 'x-forwarded-proto': 'https' } });
      assert.equal(res.status, 308);
    } finally {
      await strict.close();
    }
  });
});

describe('本番設定の検証', () => {
  const saved = {};
  const setEnv = (vars) => {
    for (const [k, v] of Object.entries(vars)) {
      saved[k] ??= process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test('本番で BASE_URL が https でなければ起動しない', () => {
    setEnv({
      NODE_ENV: 'production',
      BASE_URL: 'http://empathyworld3d.test',
      DB_ENCRYPTION_KEY: 'k'.repeat(40),
      SMTP_HOST: 'smtp.example.com',
    });
    assert.throws(() => loadConfig(), /https:\/\/ で始まる必要があります/);
    setEnv({ BASE_URL: 'https://empathyworld3d.test' });
    const config = loadConfig();
    assert.equal(config.requireHttps, true);
    assert.equal(config.secureCookies, true);
    setEnv({ NODE_ENV: undefined, BASE_URL: undefined, DB_ENCRYPTION_KEY: undefined, SMTP_HOST: undefined });
  });
});
