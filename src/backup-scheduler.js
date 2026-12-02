// 毎日決まった時刻にバックアップを実行する（scripts/backup-scheduler.js と、BACKUP_IN_APP=1 のときの Web サーバーで共用）。
import { msUntilNext, runBackup } from './backup.js';
import { openDatabase } from './db.js';

export function startBackupScheduler({ config, mailer, log = console.log, runOnStart = false }) {
  let timer = null;
  let stopped = false;

  async function once() {
    // 毎回開き直し、Web サーバー側の接続と長時間ロックを取り合わないようにする
    const db = openDatabase(config.dbPath, config.dbKey);
    try {
      await runBackup({ config, db, mailer, log });
    } finally {
      db.close();
    }
  }

  function scheduleNext() {
    if (stopped) return;
    const wait = msUntilNext(config.backupTime, config.backupTimeZone);
    const at = new Date(Date.now() + wait);
    log(`次のバックアップ: ${at.toLocaleString('ja-JP', { timeZone: config.backupTimeZone })}（${config.backupTimeZone}）`);
    timer = setTimeout(async () => {
      try {
        await once();
      } catch (err) {
        log(`バックアップ処理で予期しないエラーが発生しました: ${err?.message ?? err}`);
      }
      scheduleNext();
    }, wait);
    timer.unref?.();
  }

  log(
    `定期バックアップを開始しました: 毎日 ${config.backupTime}（${config.backupTimeZone}）/ 保存先: ${config.backupDir}` +
      (config.backupS3.bucket ? ` と s3://${config.backupS3.bucket}/${config.backupS3.prefix}` : '（外部ストレージ未設定）'),
  );
  const ready = runOnStart ? once().catch((err) => log(`起動時のバックアップに失敗しました: ${err?.message ?? err}`)) : Promise.resolve();
  ready.then(scheduleNext);

  return {
    runNow: once,
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
