// 毎日決まった時刻にバックアップを実行し続ける（Docker の backup サービスで使う）。
//   node scripts/backup-scheduler.js
// 時刻: BACKUP_TIME（既定 03:00）、タイムゾーン: BACKUP_TZ（既定 Asia/Tokyo）
// BACKUP_ON_START=1 なら起動直後にも 1 回実行する。
import { msUntilNext, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createMailer } from '../src/mailer.js';

const config = loadConfig();
const mailer = createMailer(config);

async function once() {
  // 毎回開き直し、アプリ本体と長時間ロックを取り合わないようにする
  const db = openDatabase(config.dbPath, config.dbKey);
  try {
    await runBackup({ config, db, mailer });
  } finally {
    db.close();
  }
}

function scheduleNext() {
  const wait = msUntilNext(config.backupTime, config.backupTimeZone);
  const at = new Date(Date.now() + wait);
  console.log(`次のバックアップ: ${at.toLocaleString('ja-JP', { timeZone: config.backupTimeZone })}（${config.backupTimeZone}）`);
  setTimeout(async () => {
    try {
      await once();
    } catch (err) {
      console.error('バックアップ処理で予期しないエラーが発生しました', err);
    }
    scheduleNext();
  }, wait);
}

console.log(
  `定期バックアップを開始しました: 毎日 ${config.backupTime}（${config.backupTimeZone}）/ 保存先: ${config.backupDir}` +
    (config.backupS3.bucket ? ` と s3://${config.backupS3.bucket}/${config.backupS3.prefix}` : '（外部ストレージ未設定）'),
);
if (process.env.BACKUP_ON_START === '1') await once();
scheduleNext();

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
