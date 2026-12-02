// エラーと稼働状況の監視。
// - エラーを DB に記録し（同じエラーはまとめて回数を数える）、新しいエラーは運営者に知らせる
// - リクエスト数・応答時間・エラー率をメモリ上で集計する
// - 定期的に、空き容量・エラー率・バックアップの状態を点検し、問題があれば知らせる
// 通知はメール（運営者全員 + ADMIN_NOTIFY_EMAIL）と、設定されていれば Webhook（Slack / Discord など）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import { backupStatus } from './backup.js';
import { alertMail } from './mailer.js';

const WINDOW_MS = 60 * 60_000; // 集計は直近 1 時間
const ALERT_COOLDOWN_MS = 6 * 3600_000; // 同じ種類の通知は 6 時間に 1 回まで
const NEW_ERROR_COOLDOWN_MS = 3600_000; // 同じエラーの通知は 1 時間に 1 回まで
const MAX_ALERTS_PER_HOUR = 10; // 通知が大量に届かないよう、全体でも上限を設ける
const SLOW_MS = 3000;

function fingerprintOf(source, message, stack) {
  // 行番号・数値・ID などの違いでばらけないよう、メッセージの数字を伏せ、スタックの先頭だけ使う
  const top = String(stack ?? '')
    .split('\n')
    .slice(1, 3)
    .join('|')
    .replace(/:\d+:\d+/g, '');
  const msg = String(message ?? '').replace(/\d+/g, '#').slice(0, 300);
  return crypto.createHash('sha256').update(`${source}|${msg}|${top}`).digest('hex').slice(0, 32);
}

export class Monitor {
  constructor({ db, config, mailer, fetchImpl = globalThis.fetch, statfs = fs.statfsSync, log = console.error }) {
    this.db = db;
    this.config = config;
    this.mailer = mailer;
    this.fetch = fetchImpl;
    this.statfs = statfs;
    this.log = log;
    this.startedAt = Date.now();
    this.requests = []; // [時刻, ステータス, ミリ秒]
    this.lastAlert = new Map(); // 種類 -> 時刻
    this.alertTimes = [];
    this.timer = null;
  }

  // ---- リクエストの集計 ----

  /** Express のミドルウェア。静的ファイルと死活監視は数えない。 */
  middleware() {
    return (req, res, next) => {
      if (req.path === '/healthz' || req.path.startsWith('/static/') || req.path.startsWith('/vendor/')) return next();
      const start = process.hrtime.bigint();
      res.on('finish', () => {
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        this.recordRequest(res.statusCode, ms);
        if (ms > SLOW_MS) this.log(`[遅いリクエスト] ${req.method} ${req.originalUrl} ${res.statusCode} ${Math.round(ms)}ms`);
      });
      next();
    };
  }

  recordRequest(status, ms, now = Date.now()) {
    this.requests.push([now, status, ms]);
    // 古いものを捨てる（メモリを増やし続けない）
    if (this.requests.length > 50_000 || this.requests[0][0] < now - WINDOW_MS) {
      const cutoff = now - WINDOW_MS;
      this.requests = this.requests.filter((r) => r[0] >= cutoff).slice(-50_000);
    }
  }

  stats(now = Date.now()) {
    const recent = this.requests.filter((r) => r[0] >= now - WINDOW_MS);
    const errors = recent.filter((r) => r[1] >= 500).length;
    const times = recent.map((r) => r[2]).sort((a, b) => a - b);
    const pct = (p) => (times.length ? Math.round(times[Math.min(times.length - 1, Math.floor(times.length * p))]) : 0);
    return {
      requests: recent.length,
      errors,
      errorRate: recent.length ? errors / recent.length : 0,
      p50: pct(0.5),
      p95: pct(0.95),
      lastFiveMinutes: recent.filter((r) => r[0] >= now - 5 * 60_000).length,
    };
  }

  // ---- エラーの記録 ----

  /**
   * エラーを記録する。初めてのエラー（または解決済みにした後に再発したエラー）なら知らせる。
   * source: server（サーバーの処理中）/ client（ブラウザー）/ job（バックアップなど裏の処理）
   */
  recordError(err, { source = 'server', path = '', notify = source !== 'client' } = {}) {
    try {
      const message = String(err?.message ?? err ?? '不明なエラー').slice(0, 1000);
      const stack = String(err?.stack ?? '').slice(0, 4000);
      const fp = fingerprintOf(source, message, stack);
      const existing = this.db.prepare('SELECT id, resolved_at FROM error_logs WHERE fingerprint = ?').get(fp);
      if (existing) {
        this.db
          .prepare(
            `UPDATE error_logs SET count = count + 1, last_seen = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), path = ?, resolved_at = NULL,
               stack = CASE WHEN stack = '' THEN ? ELSE stack END WHERE id = ?`,
          )
          .run(String(path).slice(0, 300), stack, existing.id);
      } else {
        // ブラウザーからの報告はだれでも送れるため、種類が増えすぎたら新しいものは記録しない
        const clientRows = "SELECT COUNT(*) AS n FROM error_logs WHERE source = 'client' AND resolved_at IS NULL";
        if (source === 'client' && this.db.prepare(clientRows).get().n >= 500) return null;
        this.db
          .prepare('INSERT INTO error_logs (fingerprint, source, message, stack, path) VALUES (?, ?, ?, ?, ?)')
          .run(fp, source, message, stack, String(path).slice(0, 300));
      }
      const isNew = !existing || existing.resolved_at;
      if (notify && isNew) {
        void this.alert(`error:${fp}`, existing ? 'エラーが再発しました' : '新しいエラーが発生しました', [
          `${existing ? '解決済みにしていたエラーが、また発生しました。' : 'これまでになかったエラーが発生しました。'}`,
          '',
          `内容: ${message}`,
          path ? `場所: ${path}` : '',
          `種類: ${{ server: 'サーバー', client: 'ブラウザー', job: '裏の処理' }[source]}`,
          '',
          '同じエラーが続いても、通知は1時間に1回までです。運営画面の「エラー」で回数を確認できます。',
        ].filter((l) => l !== null), { cooldownMs: existing ? 0 : NEW_ERROR_COOLDOWN_MS }); // 解決済みにした後の再発はすぐ知らせる
      }
      return fp;
    } catch (e) {
      // 記録に失敗しても、元の処理は止めない
      this.log('エラーの記録に失敗しました', e);
      return null;
    }
  }

  // ---- 通知 ----

  /** 運営者に知らせる。同じ種類は cooldownMs の間 1 回まで、全体でも 1 時間に MAX_ALERTS_PER_HOUR 回まで。 */
  async alert(kind, subject, lines, { cooldownMs = ALERT_COOLDOWN_MS, now = Date.now() } = {}) {
    const last = this.lastAlert.get(kind);
    if (last && now - last < cooldownMs) return false;
    this.alertTimes = this.alertTimes.filter((t) => t > now - 3600_000);
    if (this.alertTimes.length >= MAX_ALERTS_PER_HOUR) return false;
    this.lastAlert.set(kind, now);
    this.alertTimes.push(now);

    const recipients = this.recipients();
    for (const to of recipients) {
      try {
        await this.mailer.send(alertMail(this.config, { to, subject, lines }));
      } catch (e) {
        this.log('監視の通知メールを送れませんでした', e?.message ?? e);
      }
    }
    if (this.config.alertWebhookUrl && this.fetch) {
      try {
        const text = `【${this.config.siteName}】${subject}\n${lines.filter(Boolean).join('\n')}`;
        // Slack は text、Discord は content を読む
        await this.fetch(this.config.alertWebhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, content: text.slice(0, 1900) }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch (e) {
        this.log('監視の Webhook 通知に失敗しました', e?.message ?? e);
      }
    }
    return true;
  }

  recipients() {
    const admins = this.db
      .prepare("SELECT email FROM users WHERE role = 'admin' AND status = 'active' AND email_verified_at IS NOT NULL")
      .all()
      .map((r) => r.email);
    return [...new Set([...admins, ...this.config.adminNotifyEmails])];
  }

  // ---- 稼働状況 ----

  disk() {
    try {
      const s = this.statfs(this.config.dataDir);
      const total = Number(s.blocks) * Number(s.bsize);
      const free = Number(s.bavail) * Number(s.bsize);
      return { total, free, freePercent: total ? (free / total) * 100 : 100 };
    } catch {
      return null;
    }
  }

  dbSize() {
    let size = 0;
    for (const suffix of ['', '-wal']) {
      try {
        size += fs.statSync(this.config.dbPath + suffix).size;
      } catch {
        // ない場合は 0
      }
    }
    return size;
  }

  /** 運営画面用の状況まとめ。 */
  snapshot(now = Date.now()) {
    const mem = process.memoryUsage();
    const backup = backupStatus(this.db);
    const lastOk = backup.lastSuccess?.at ? Date.parse(backup.lastSuccess.at) : 0;
    return {
      uptimeSeconds: Math.round((now - this.startedAt) / 1000),
      node: process.version,
      memory: { rss: mem.rss, heapUsed: mem.heapUsed },
      disk: this.disk(),
      dbSize: this.dbSize(),
      requests: this.stats(now),
      openErrors: this.db.prepare('SELECT COUNT(*) AS n FROM error_logs WHERE resolved_at IS NULL').get().n,
      backup: { ...backup, hoursSinceSuccess: lastOk ? (now - lastOk) / 3600_000 : null },
    };
  }

  // ---- 定期点検 ----

  /** 空き容量・エラー率・バックアップを点検し、問題があれば知らせる。見つけた問題の一覧を返す。 */
  async check(now = Date.now()) {
    const problems = [];
    const disk = this.disk();
    const warnPercent = this.config.diskWarnPercent;
    if (disk && (disk.freePercent < warnPercent || disk.free < 1024 ** 3)) {
      problems.push('disk');
      await this.alert('disk', '保存領域の空きが少なくなっています', [
        `データの保存先の空きが ${(disk.free / 1024 ** 3).toFixed(1)} GB（${disk.freePercent.toFixed(1)}%）です。`,
        '空きがなくなると、投稿やバックアップに失敗します。古いバックアップの削除や、容量の追加を検討してください。',
      ], { now });
    }
    const s = this.stats(now);
    if (s.requests >= 20 && s.errorRate >= 0.05) {
      problems.push('error-rate');
      await this.alert('error-rate', 'エラーが多く発生しています', [
        `直近1時間のリクエスト ${s.requests} 件のうち、${s.errors} 件（${(s.errorRate * 100).toFixed(1)}%）がエラーになっています。`,
        '運営画面の「エラー」で内容を確認してください。',
      ], { now });
    }
    const backup = backupStatus(this.db);
    const lastOk = backup.lastSuccess?.at ? Date.parse(backup.lastSuccess.at) : 0;
    // 起動直後（まだ 1 度も動いていない時間帯）は知らせない
    if (now - this.startedAt > 36 * 3600_000 && (!lastOk || now - lastOk > 36 * 3600_000)) {
      problems.push('backup');
      await this.alert('backup', 'バックアップが36時間以上取れていません', [
        lastOk ? `最後に成功したのは ${new Date(lastOk).toISOString()} です。` : 'まだ一度も成功していません。',
        '定期バックアップ（backup サービス）が動いているか確認してください。',
      ], { now });
    }
    return problems;
  }

  start() {
    if (this.timer || !this.config.monitorIntervalMs) return;
    this.timer = setInterval(() => {
      this.check().catch((e) => this.log('定期点検に失敗しました', e));
    }, this.config.monitorIntervalMs);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }
}
