// バックアップ（.ew3dbak）を、空のフォルダに展開する。稼働中のデータは書き換えない。
//   npm run restore -- <バックアップファイル> <展開先フォルダ>
//
// 展開後の戻し方:
//   1. サーバー（Docker なら docker compose stop app backup）を止める
//   2. 展開先の empathyworld3d.db を data/empathyworld3d.db に、uploads/ を data/uploads/ に置き換える
//      （data/empathyworld3d.db-wal と -shm が残っていれば削除する）
//   3. バックアップ作成時と同じ DB_ENCRYPTION_KEY で起動する
import path from 'node:path';
import { restoreBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';

const [file, outDir] = process.argv.slice(2);
if (!file || !outDir) {
  console.error('使い方: npm run restore -- <バックアップファイル> <展開先フォルダ（空のフォルダ）>');
  process.exit(1);
}

const config = loadConfig();
try {
  const result = await restoreBackup(path.resolve(file), config.backupKey, path.resolve(outDir));
  // 展開した DB が今の暗号化キーで開けるか確かめる
  const db = openDatabase(result.dbFile, config.dbKey);
  const users = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const models = db.prepare('SELECT COUNT(*) AS n FROM models WHERE deleted_at IS NULL').get().n;
  db.close();
  console.log(`展開しました: ${path.resolve(outDir)}（ユーザー ${users} 人・モデル ${models} 件）`);
  console.log('戻し方はこのスクリプト（scripts/restore.js）の先頭のコメントを参照してください。');
} catch (err) {
  console.error(`復元できませんでした: ${err.message}`);
  process.exit(1);
}
