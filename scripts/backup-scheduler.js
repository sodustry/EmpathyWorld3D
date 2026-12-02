// 毎日決まった時刻にバックアップを実行し続ける（Docker の backup サービスで使う）。
//   node scripts/backup-scheduler.js
// 時刻: BACKUP_TIME（既定 03:00）、タイムゾーン: BACKUP_TZ（既定 Asia/Tokyo）
// BACKUP_ON_START=1 なら起動直後にも 1 回実行する。
// Fly.io などでは、この代わりに BACKUP_IN_APP=1 で Web サーバーの中で動かす。
import { startBackupScheduler } from '../src/backup-scheduler.js';
import { loadConfig } from '../src/config.js';
import { createMailer } from '../src/mailer.js';

const config = loadConfig();
startBackupScheduler({ config, mailer: createMailer(config), runOnStart: process.env.BACKUP_ON_START === '1' });

// タイマーは unref しているので、プロセスが終わらないよう保持する
setInterval(() => {}, 1 << 30);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
