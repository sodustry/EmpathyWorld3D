import { createApp } from './app.js';
import { startBackupScheduler } from './backup-scheduler.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const app = createApp(config);

// 処理しきれなかったエラーも記録して知らせる
process.on('unhandledRejection', (reason) => {
  console.error('処理されなかったエラー（Promise）:', reason);
  app.locals.monitor.recordError(reason instanceof Error ? reason : new Error(String(reason)), { source: 'server', path: 'unhandledRejection' });
});
process.on('uncaughtException', (err) => {
  console.error('処理されなかったエラー:', err);
  app.locals.monitor.recordError(err, { source: 'server', path: 'uncaughtException' });
  // 状態が壊れている可能性があるので、記録と通知の時間を少し待ってから終了する（Docker が再起動する）
  setTimeout(() => process.exit(1), 3000).unref();
});

if (config.backupInApp) {
  // 定期バックアップをこのプロセスの中で動かす（Fly.io など）
  startBackupScheduler({ config, mailer: app.locals.mailer });
}

app.listen(config.port, () => {
  console.log(`${config.siteName} を起動しました: http://localhost:${config.port}`);
  if (!config.clamdHost) {
    console.log('注意: CLAMD_HOST が未設定のため、ウイルス検査は組み込み検査（実行ファイル・EICAR 検出）のみです。');
  }
});
