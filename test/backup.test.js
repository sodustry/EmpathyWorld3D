// 定期バックアップ（NFR-03）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { BACKUP_EXT, createBackup, msUntilNext, restoreBackup, rotateLocal, rotateRemote, runBackup } from '../src/backup.js';
import { openDatabase } from '../src/db.js';
import { makeGlb, modelIdFrom, startServer } from './helpers.js';

let ctx;
let tmp;
const glb = makeGlb();
before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ew3d-bk-'));
  ctx = await startServer({ backupDir: path.join(tmp, 'backups'), backupKeep: 3, backupRemoteKeep: 2, adminNotifyEmails: ['ops@empathyworld3d.test'] });
  const c = ctx.client();
  await c.signup('backup-user@example.com', 'バックアップ確認');
  modelIdFrom(await c.upload({ title: 'バックアップ対象' }, { name: 'b.glb', data: glb }));
  await ctx.client().signup('backup-admin@example.com', '運営');
  ctx.db.prepare("UPDATE users SET role = 'admin' WHERE email = 'backup-admin@example.com'").run();
});
after(async () => {
  await ctx.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** テスト用の外部ストレージ（メモリ上）。 */
function memoryStorage() {
  const objects = new Map();
  return {
    objects,
    description: 'memory://bucket/',
    async put(name, file) {
      objects.set(`fw/${name}`, fs.readFileSync(file));
      return `fw/${name}`;
    },
    async list() {
      return [...objects.keys()].map((key) => ({ key }));
    },
    async remove(keys) {
      for (const k of keys) objects.delete(k);
    },
  };
}

const quiet = () => {};

describe('アーカイブの作成と復元', () => {
  let archive;
  before(async () => {
    archive = (await createBackup(ctx.config, { db: ctx.db })).file;
  });

  test('アーカイブは暗号化され、会員情報もモデルファイルも中身から読めない', () => {
    const raw = fs.readFileSync(archive);
    assert.equal(raw.subarray(0, 7).toString(), 'FW3DBK1');
    assert.ok(archive.endsWith(BACKUP_EXT));
    assert.equal(raw.includes('backup-user@example.com'), false);
    assert.equal(raw.includes(glb.subarray(0, 12)), false);
  });

  test('同じキーで復元すると、DB とアップロードファイルが元どおりになる', async () => {
    const out = path.join(tmp, 'restore-ok');
    const result = await restoreBackup(archive, ctx.config.backupKey, out);
    const db = openDatabase(result.dbFile, ctx.config.dbKey);
    assert.ok(db.prepare("SELECT 1 FROM users WHERE email = 'backup-user@example.com'").get());
    const stored = db.prepare("SELECT stored_name FROM models WHERE title = 'バックアップ対象'").get().stored_name;
    db.close();
    assert.deepEqual(fs.readFileSync(path.join(result.uploadDir, 'models', stored)), glb);
  });

  test('キーが違う・改ざんされている・別のファイルの場合は展開しない', async () => {
    await assert.rejects(restoreBackup(archive, 'wrong-key-wrong-key-wrong-key-xx', path.join(tmp, 'r1')), /復号できませんでした/);
    assert.deepEqual(fs.readdirSync(path.join(tmp, 'r1')), []);

    const tampered = path.join(tmp, 'tampered.ew3dbak');
    const buf = fs.readFileSync(archive);
    buf[Math.floor(buf.length / 2)] ^= 0xff;
    fs.writeFileSync(tampered, buf);
    await assert.rejects(restoreBackup(tampered, ctx.config.backupKey, path.join(tmp, 'r2')), /復号できませんでした/);

    const other = path.join(tmp, 'other.ew3dbak');
    fs.writeFileSync(other, Buffer.alloc(100, 1));
    await assert.rejects(restoreBackup(other, ctx.config.backupKey, path.join(tmp, 'r3')), /バックアップファイルではありません/);
  });

  test('展開先が空でなければ上書きしない', async () => {
    const out = path.join(tmp, 'not-empty');
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'keep.txt'), 'x');
    await assert.rejects(restoreBackup(archive, ctx.config.backupKey, out), /空ではありません/);
  });
});

describe('世代管理', () => {
  test('サーバー内は新しい順に指定数だけ残す', () => {
    const dir = path.join(tmp, 'rot');
    fs.mkdirSync(dir);
    const names = ['01', '02', '03', '04', '05'].map((d) => `empathyworld3d-2026-12-${d}T03-00-00-000Z${BACKUP_EXT}`);
    for (const n of names) fs.writeFileSync(path.join(dir, n), 'x');
    fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'x');
    assert.deepEqual(rotateLocal(dir, 2), names.slice(0, 3));
    assert.deepEqual(fs.readdirSync(dir).sort(), [...names.slice(3), 'unrelated.txt'].sort());
  });

  test('外部ストレージも新しい順に指定数だけ残す', async () => {
    const s = memoryStorage();
    for (const d of ['01', '02', '03']) s.objects.set(`fw/empathyworld3d-2026-12-${d}T03-00-00-000Z${BACKUP_EXT}`, Buffer.from('x'));
    s.objects.set('fw/other-file.txt', Buffer.from('x'));
    assert.deepEqual(await rotateRemote(s, 1), [`fw/empathyworld3d-2026-12-01T03-00-00-000Z${BACKUP_EXT}`, `fw/empathyworld3d-2026-12-02T03-00-00-000Z${BACKUP_EXT}`]);
    assert.equal(s.objects.size, 2);
  });
});

describe('定期実行（runBackup）', () => {
  test('成功すると外部ストレージに送り、結果を運営画面に表示する', async () => {
    const storage = memoryStorage();
    const result = await runBackup({ config: ctx.config, db: ctx.db, mailer: ctx.app.locals.mailer, storage, log: quiet });
    assert.equal(result.ok, true);
    assert.equal(storage.objects.size, 1);
    assert.match(result.remote, /^memory:\/\/bucket\/empathyworld3d-.*\.ew3dbak$/);

    const admin = ctx.client();
    await admin.login('backup-admin@example.com');
    const page = await admin.getText('/admin');
    assert.match(page.text, /最後に成功/);
    assert.match(page.text, /memory:\/\/bucket\//);
    assert.doesNotMatch(page.text, /失敗しました/);
  });

  test('毎日続けても、サーバー内・外部とも指定数を超えて溜まらない', async () => {
    const storage = memoryStorage();
    for (let day = 1; day <= 5; day++) {
      const now = new Date(Date.UTC(2027, 0, day, 18));
      assert.equal((await runBackup({ config: ctx.config, db: ctx.db, mailer: ctx.app.locals.mailer, storage, now, log: quiet })).ok, true);
    }
    const local = fs.readdirSync(ctx.config.backupDir).filter((f) => f.endsWith(BACKUP_EXT));
    assert.equal(local.length, ctx.config.backupKeep);
    assert.equal(storage.objects.size, ctx.config.backupRemoteKeep);
    assert.ok([...storage.objects.keys()].every((k) => k.includes('2027-01-04') || k.includes('2027-01-05')));
  });

  test('失敗すると運営者に至急メールを送り、運営画面に表示する', async () => {
    ctx.mails.length = 0;
    const broken = { description: 'x', put: async () => { throw new Error('外部ストレージに接続できません'); }, list: async () => [], remove: async () => {} };
    const result = await runBackup({ config: ctx.config, db: ctx.db, mailer: ctx.app.locals.mailer, storage: broken, log: quiet });
    assert.equal(result.ok, false);
    const mails = ctx.mails.filter((m) => /バックアップに失敗しました/.test(m.subject));
    assert.deepEqual(mails.map((m) => m.to).sort(), ['backup-admin@example.com', 'ops@empathyworld3d.test']);
    assert.match(mails[0].subject, /至急/);
    assert.match(mails[0].text, /外部ストレージに接続できません/);

    const admin = ctx.client();
    await admin.login('backup-admin@example.com');
    const page = await admin.getText('/admin');
    assert.match(page.text, /前回のバックアップは失敗しました/);
    assert.match(page.text, /外部ストレージに接続できません/);
  });

  test('作業用ファイルを残さない', () => {
    const leftovers = fs.readdirSync(ctx.config.backupDir).filter((f) => f.startsWith('.work-') || f.endsWith('.partial'));
    assert.deepEqual(leftovers, []);
  });
});

describe('実行時刻の計算', () => {
  test('日本時間の指定時刻までの待ち時間を計算する', () => {
    // 2026-12-01 02:30 JST = 2026-11-30 17:30 UTC → 03:00 JST まで 30 分
    assert.equal(msUntilNext('03:00', 'Asia/Tokyo', new Date('2026-11-30T17:30:00Z')), 30 * 60_000);
    // 03:00 ちょうど・過ぎた後は翌日
    assert.equal(msUntilNext('03:00', 'Asia/Tokyo', new Date('2026-11-30T18:00:00Z')), 24 * 3600_000);
    assert.equal(msUntilNext('03:00', 'Asia/Tokyo', new Date('2026-11-30T18:00:01.500Z')), 24 * 3600_000 - 1500);
    assert.equal(msUntilNext('00:15', 'UTC', new Date('2026-12-01T23:45:00Z')), 30 * 60_000);
  });

  test('時刻の形式が正しくなければエラー', () => {
    assert.throws(() => msUntilNext('25:00', 'Asia/Tokyo'), /BACKUP_TIME/);
    assert.throws(() => msUntilNext('3時', 'Asia/Tokyo'), /BACKUP_TIME/);
  });
});
