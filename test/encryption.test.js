// データベースファイルの暗号化
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';
import { isPlaintextDatabase, openDatabase } from '../src/db.js';
import { startServer } from './helpers.js';

let ctx;
let tmp;
before(async () => {
  ctx = await startServer();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ew3d-enc-'));
});
after(async () => {
  await ctx.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function rawFiles(dbPath) {
  return [dbPath, `${dbPath}-wal`].filter((p) => fs.existsSync(p)).map((p) => fs.readFileSync(p));
}

test('会員情報はデータベースファイルに平文で書き込まれない', async () => {
  const c = ctx.client();
  await c.signup('secret-member@example.com', '秘密の会員');
  ctx.db.pragma('wal_checkpoint(TRUNCATE)');
  assert.equal(isPlaintextDatabase(ctx.config.dbPath), false);
  for (const buf of rawFiles(ctx.config.dbPath)) {
    assert.equal(buf.includes('secret-member@example.com'), false);
    assert.equal(buf.includes(Buffer.from('秘密の会員')), false);
  }
  // アプリからは通常どおり読める
  const row = ctx.db.prepare('SELECT display_name FROM users WHERE email = ?').get('secret-member@example.com');
  assert.equal(row.display_name, '秘密の会員');
});

test('キーなし・誤ったキーでは読めない', () => {
  const dbPath = path.join(tmp, 'wrong.db');
  const db = openDatabase(dbPath, 'correct-key-correct-key-correct-key');
  db.prepare("INSERT INTO users (email, password_hash, display_name) VALUES ('a@example.com', 'x', 'a')").run();
  db.close();

  assert.throws(() => openDatabase(dbPath, 'wrong-key-wrong-key-wrong-key-wrong'), /暗号化キーが正しくありません/);
  const raw = new Database(dbPath);
  assert.throws(() => raw.prepare('SELECT * FROM users').all(), /not a database/);
  raw.close();
});

test('暗号化されていない既存のデータベースは開くときに暗号化される', () => {
  const dbPath = path.join(tmp, 'legacy.db');
  const plain = new Database(dbPath);
  plain.pragma('journal_mode = WAL');
  plain.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT)');
  plain.prepare('INSERT INTO users (email) VALUES (?)').run('legacy@example.com');
  plain.close();
  assert.equal(isPlaintextDatabase(dbPath), true);

  const db = openDatabase(dbPath, 'migration-key-migration-key-12345');
  assert.equal(db.prepare('SELECT email FROM users').get().email, 'legacy@example.com');
  db.close();
  assert.equal(isPlaintextDatabase(dbPath), false);
  for (const buf of rawFiles(dbPath)) assert.equal(buf.includes('legacy@example.com'), false);
});

test('VACUUM INTO で作るバックアップも暗号化される', () => {
  const dest = path.join(tmp, 'backup.db');
  ctx.db.prepare('VACUUM INTO ?').run(dest);
  assert.equal(isPlaintextDatabase(dest), false);
  assert.equal(fs.readFileSync(dest).includes('secret-member@example.com'), false);
  const restored = openDatabase(dest, ctx.config.dbKey);
  assert.ok(restored.prepare('SELECT 1 FROM users WHERE email = ?').get('secret-member@example.com'));
  restored.close();
});
