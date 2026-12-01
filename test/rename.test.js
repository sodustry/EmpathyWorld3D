// 名前の変更（FreeWorld3D → EmpathyWorld3D）で、旧名時代のデータを引き継げること
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { rotateLocal } from '../src/backup.js';
import { getLicense } from '../src/catalog.js';
import { openDatabase } from '../src/db.js';
import { startServer } from './helpers.js';

let tmp;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ew3d-rename-'));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const KEY = 'rename-test-key-0123456789abcdef0123';

test('旧名の DB ファイル（freeworld3d.db）は新しい名前に移して開く', () => {
  const dir = path.join(tmp, 'db');
  const legacy = openDatabase(path.join(dir, 'freeworld3d.db'), KEY);
  legacy.prepare("INSERT INTO users (email, password_hash, display_name) VALUES ('old@example.com', 'x', 'old')").run();
  legacy.close();

  const db = openDatabase(path.join(dir, 'empathyworld3d.db'), KEY);
  assert.ok(db.prepare("SELECT 1 FROM users WHERE email = 'old@example.com'").get());
  db.close();
  assert.equal(fs.existsSync(path.join(dir, 'freeworld3d.db')), false);
});

test('旧名の独自ライセンス ID は新しい ID に置き換わる', () => {
  const dbPath = path.join(tmp, 'lic', 'empathyworld3d.db');
  const db = openDatabase(dbPath, KEY);
  db.prepare("INSERT INTO users (email, password_hash, display_name) VALUES ('l@example.com', 'x', 'l')").run();
  db.prepare(
    `INSERT INTO models (user_id, title, category, license, file_name, file_format, file_size)
     VALUES (1, 't', 'prop', 'FW3D-FREE-USE', 'a.obj', 'obj', 1)`,
  ).run();
  db.close();
  const reopened = openDatabase(dbPath, KEY);
  assert.equal(reopened.prepare('SELECT license FROM models').get().license, 'EW3D-FREE-USE');
  reopened.close();
  assert.match(getLicense('EW3D-FREE-USE').name, /EmpathyWorld3D/);
});

test('旧名のバックアップも日時順に世代管理する', () => {
  const dir = path.join(tmp, 'bk');
  fs.mkdirSync(dir);
  const names = [
    'freeworld3d-2026-12-01T03-00-00-000Z.fw3dbak',
    'freeworld3d-2026-12-02T03-00-00-000Z.fw3dbak',
    'empathyworld3d-2026-12-03T03-00-00-000Z.ew3dbak',
    'empathyworld3d-2026-12-04T03-00-00-000Z.ew3dbak',
  ];
  for (const n of names) fs.writeFileSync(path.join(dir, n), 'x');
  assert.deepEqual(rotateLocal(dir, 2), names.slice(0, 2));
  assert.deepEqual(fs.readdirSync(dir).sort(), names.slice(2).sort());
});

test('画面・メールに新しい名前が出る', async () => {
  const ctx = await startServer();
  try {
    const { text } = await ctx.client().getText('/');
    assert.match(text, /<title>EmpathyWorld3D/);
    assert.doesNotMatch(text, /FreeWorld3D/);
    await ctx.client().signup('rename@example.com', 'x', 'password123', { verify: false });
    assert.match(ctx.mails.at(-1).subject, /【EmpathyWorld3D】/);
  } finally {
    await ctx.close();
  }
});
