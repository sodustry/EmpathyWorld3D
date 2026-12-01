// サムネイルの自動作成。サムネイルなしで投稿されたモデルに、サーバー側で画像を作って設定する。
// 1件ずつ順番にワーカースレッドで処理し、時間がかかりすぎるものは打ち切る。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

const WORKER_URL = new URL('./thumbnail/worker.js', import.meta.url);

/** 1つのファイルからサムネイル PNG を作る。作れなければ null。 */
export function generateThumbnail(file, format, { timeoutMs = 60_000, resourceLimits } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      resolve(value);
    };
    const worker = new Worker(WORKER_URL, {
      workerData: { file, format },
      resourceLimits: resourceLimits ?? { maxOldGenerationSizeMb: 1024 },
    });
    const timer = setTimeout(() => done({ ok: false, reason: 'timeout' }), timeoutMs);
    worker.on('message', (msg) => done(msg.ok ? { ok: true, png: Buffer.from(msg.png) } : msg));
    worker.on('error', (err) => done({ ok: false, reason: String(err?.message ?? err) }));
    worker.on('exit', (code) => done({ ok: false, reason: `worker exited (${code})` }));
  });
}

export class ThumbnailQueue {
  constructor({ db, config, log = console.log }) {
    this.db = db;
    this.config = config;
    this.log = log;
    this.queue = [];
    this.queued = new Set();
    this.running = null;
    this.idleWaiters = [];
    this.stopped = false;
  }

  /** モデルを順番待ちに入れる（重複は無視）。 */
  enqueue(modelId) {
    if (this.stopped || this.queued.has(modelId)) return;
    this.queued.add(modelId);
    this.queue.push(modelId);
    if (!this.running) this.running = this.#drain();
  }

  /** サムネイルがない既存モデルをまとめて順番待ちに入れる。件数を返す。 */
  backfill() {
    const rows = this.db
      .prepare(
        `SELECT id FROM models WHERE thumbnail_name IS NULL AND stored_name IS NOT NULL AND deleted_at IS NULL
           AND thumbnail_failed_at IS NULL ORDER BY id`,
      )
      .all();
    for (const r of rows) this.enqueue(r.id);
    return rows.length;
  }

  /** 順番待ちが空になるまで待つ（テスト・スクリプト用）。 */
  idle() {
    if (!this.running) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  stop() {
    this.stopped = true;
    this.queue.length = 0;
  }

  async #drain() {
    while (this.queue.length && !this.stopped) {
      const id = this.queue.shift();
      try {
        await this.process(id);
      } catch (err) {
        this.log(`サムネイルの自動作成でエラー（モデル #${id}）: ${err?.message ?? err}`);
      } finally {
        this.queued.delete(id);
      }
    }
    this.running = null;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  async process(id) {
    const { db, config } = this;
    const model = db.prepare('SELECT id, stored_name, file_format, thumbnail_name, deleted_at FROM models WHERE id = ?').get(id);
    if (!model || model.deleted_at || model.thumbnail_name || !model.stored_name) return 'skipped';
    const file = path.join(config.uploadDir, 'models', model.stored_name);
    const result = await generateThumbnail(file, model.file_format, { timeoutMs: config.thumbnailTimeoutMs });
    if (!result.ok) {
      // 描けないモデル（形式の都合など）は何度も試さないよう記録しておく
      db.prepare("UPDATE models SET thumbnail_failed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(id);
      this.log(`サムネイルを自動作成できませんでした（モデル #${id}）: ${result.reason ?? '原因不明'}`);
      return 'failed';
    }
    const name = `${crypto.randomBytes(16).toString('hex')}.png`;
    const dest = path.join(config.uploadDir, 'thumbs', name);
    await fs.promises.writeFile(dest, result.png);
    // 待っている間に投稿者がサムネイルを設定していたら、そちらを優先する
    const updated = db
      .prepare('UPDATE models SET thumbnail_name = ?, thumbnail_auto = 1 WHERE id = ? AND thumbnail_name IS NULL AND deleted_at IS NULL')
      .run(name, id);
    if (updated.changes === 0) {
      await fs.promises.rm(dest, { force: true });
      return 'skipped';
    }
    return 'created';
  }
}
