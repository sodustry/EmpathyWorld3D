// サムネイルのないモデルに、まとめてサムネイルを自動作成する。
//   npm run thumbnails            … サムネイルのないモデルだけ
//   npm run thumbnails -- --retry … 前に作れなかったモデルももう一度試す
// サーバー起動時にも同じ処理が裏で動くので、通常は実行しなくてよい。
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { ThumbnailQueue } from '../src/thumbnails.js';

const config = loadConfig();
const db = openDatabase(config.dbPath, config.dbKey);
if (process.argv.includes('--retry')) {
  const n = db.prepare('UPDATE models SET thumbnail_failed_at = NULL WHERE thumbnail_failed_at IS NOT NULL').run().changes;
  console.log(`前に作れなかった ${n} 件も、もう一度試します。`);
}
const queue = new ThumbnailQueue({ db, config });
const results = { created: 0, failed: 0, skipped: 0 };
const original = queue.process.bind(queue);
queue.process = async (id) => {
  const r = await original(id);
  results[r] = (results[r] ?? 0) + 1;
  console.log(`モデル #${id}: ${{ created: '作成しました', failed: '作れませんでした', skipped: '対象外' }[r] ?? r}`);
  return r;
};
const total = queue.backfill();
console.log(`対象: ${total} 件`);
await queue.idle();
db.close();
console.log(`完了: 作成 ${results.created} 件・作成できず ${results.failed} 件・対象外 ${results.skipped} 件`);
