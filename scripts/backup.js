// バックアップを今すぐ 1 回作成する（NFR-03）。
//   npm run backup
// backups/ に暗号化したアーカイブ（.ew3dbak）を作り、外部ストレージが設定されていれば送る。
// 毎日の自動実行は scripts/backup-scheduler.js（Docker では backup サービス）が行う。
// 復元は npm run restore -- <ファイル> <展開先フォルダ>
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createMailer } from '../src/mailer.js';
import { runBackup } from '../src/backup.js';

const config = loadConfig();
const db = openDatabase(config.dbPath, config.dbKey);
try {
  const result = await runBackup({ config, db, mailer: createMailer(config) });
  process.exitCode = result.ok ? 0 : 1;
} finally {
  db.close();
}
