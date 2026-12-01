// 投稿データ（DB）とモデルファイルのバックアップを作成する（NFR-03）。
//   npm run backup
// backups/<日時>/ に DB の整合性のとれたコピーとアップロードファイルを保存する。
// 定期実行（cron / タスクスケジューラ）と、別ストレージへの転送は運用側で設定する。
// 復元: サーバー停止 → data/freeworld3d.db と data/uploads をバックアップの内容で置き換え → 起動。
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';

const config = loadConfig();
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dest = path.join(config.backupDir, stamp);
fs.mkdirSync(dest, { recursive: true });

const db = openDatabase(config.dbPath, config.dbKey);
const dbDest = path.join(dest, 'freeworld3d.db');
db.prepare('VACUUM INTO ?').run(dbDest);
db.close();

fs.cpSync(config.uploadDir, path.join(dest, 'uploads'), { recursive: true });

const keep = Number(process.env.BACKUP_KEEP ?? 14);
const all = fs
  .readdirSync(config.backupDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();
for (const old of all.slice(0, Math.max(0, all.length - keep))) {
  fs.rmSync(path.join(config.backupDir, old), { recursive: true, force: true });
}

console.log(`バックアップを作成しました: ${dest}`);
