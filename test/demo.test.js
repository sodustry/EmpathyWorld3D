// デモ公開（β版）モード
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startServer } from './helpers.js';

test('デモモードでは全ページに案内と β 表示、規約に特約を出す', async () => {
  const ctx = await startServer({ demoMode: true, demoEndDate: '2027-03-31' });
  try {
    const home = await ctx.client().getText('/');
    assert.match(home.text, /デモ公開中（β版）/);
    assert.match(home.text, /2027-03-31 まで予定/);
    assert.match(home.text, /class="beta-badge"/);
    const terms = await ctx.client().getText('/terms');
    assert.match(terms.text, /id="demo"/);
    assert.match(terms.text, /正式版にそのまま引き継ぐ予定/);
  } finally {
    await ctx.close();
  }
});

test('通常は案内を出さない', async () => {
  const ctx = await startServer();
  try {
    const home = await ctx.client().getText('/');
    assert.doesNotMatch(home.text, /デモ公開中/);
    assert.doesNotMatch((await ctx.client().getText('/terms')).text, /id="demo"/);
  } finally {
    await ctx.close();
  }
});
