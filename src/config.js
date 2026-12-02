import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function int(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * サービス設定。要件定義書 §11 の未決事項（容量上限・対応形式など）は
 * ここで環境変数から上書きできるようにしている。
 */
export function loadConfig(overrides = {}) {
  const env = process.env;
  const dataDir = overrides.dataDir ?? env.DATA_DIR ?? path.join(ROOT, 'data');
  const config = {
    root: ROOT,
    env: env.NODE_ENV ?? 'development',
    port: int(env.PORT, 3000),
    siteName: env.SITE_NAME ?? 'EmpathyWorld3D',
    dataDir,
    dbPath: path.join(dataDir, 'empathyworld3d.db'),
    uploadDir: path.join(dataDir, 'uploads'),
    tmpDir: path.join(dataDir, 'tmp'),
    backupDir: overrides.backupDir ?? env.BACKUP_DIR ?? path.join(ROOT, 'backups'),
    // 定期バックアップ（NFR-03）
    backupTime: env.BACKUP_TIME ?? '03:00', // 毎日この時刻に実行
    backupTimeZone: env.BACKUP_TZ ?? 'Asia/Tokyo',
    backupKeep: int(env.BACKUP_KEEP, 7), // サーバー内に残す世代数
    backupRemoteKeep: int(env.BACKUP_REMOTE_KEEP, 30), // 外部ストレージに残す世代数
    // 外部ストレージ（S3 互換）。BACKUP_S3_BUCKET を設定すると有効になる
    backupS3: {
      bucket: env.BACKUP_S3_BUCKET ?? '',
      region: env.BACKUP_S3_REGION ?? 'auto',
      endpoint: env.BACKUP_S3_ENDPOINT ?? '',
      accessKeyId: env.BACKUP_S3_ACCESS_KEY_ID ?? '',
      secretAccessKey: env.BACKUP_S3_SECRET_ACCESS_KEY ?? '',
      prefix: (env.BACKUP_S3_PREFIX ?? 'empathyworld3d/').replace(/^\/+/, ''),
      forcePathStyle: env.BACKUP_S3_FORCE_PATH_STYLE === '1',
    },

    // 容量上限（NFR-02）。運用開始前に見直す。
    maxModelBytes: int(env.MAX_MODEL_MB, 100) * 1024 * 1024,
    maxThumbnailBytes: int(env.MAX_THUMBNAIL_MB, 5) * 1024 * 1024,
    userQuotaBytes: int(env.USER_QUOTA_MB, 1024) * 1024 * 1024,

    // ClamAV (clamd) を使う場合のみ設定する。未設定なら組み込み検査のみ。
    clamdHost: env.CLAMD_HOST ?? '',
    clamdPort: int(env.CLAMD_PORT, 3310),

    // HTTPS 終端はリバースプロキシ（Caddy）で行う前提。本番では Cookie を Secure にし、
    // HTTP で届いたリクエストは HTTPS にリダイレクトする。
    secureCookies: env.NODE_ENV === 'production',
    requireHttps: env.NODE_ENV === 'production',
    trustProxy: env.TRUST_PROXY ?? (env.NODE_ENV === 'production' ? '1' : ''),

    // デモ公開（β版）期間中は 1。全ページに案内を出す。DEMO_END_DATE（例: 2027-03-31）を書くと終了予定日も表示する
    demoMode: env.DEMO_MODE === '1',
    demoEndDate: env.DEMO_END_DATE ?? '',
    // 定期バックアップを Web サーバーと同じプロセスで動かす（Fly.io など、ディスクを 1 台にしか付けられない場所向け）
    backupInApp: env.BACKUP_IN_APP === '1',

    // メンテナンス時は true にすると閲覧以外を停止して案内を表示する（NFR-03）。
    maintenance: env.MAINTENANCE_MODE === '1',

    // 不正利用対策のレート制限。テストでは無効化できる。
    rateLimit: env.DISABLE_RATE_LIMIT !== '1',

    contactEmail: env.CONTACT_EMAIL ?? 'support@example.com',

    // データの保存: 最後の更新（ログイン・利用）から RETENTION_DAYS 日たつと、その人のモデルを削除する
    retentionDays: int(env.RETENTION_DAYS, 30),
    retentionWarnDays: int(env.RETENTION_WARN_DAYS, 7),
    retentionIntervalMs: int(env.RETENTION_CHECK_MIN, 60) * 60_000, // 点検の間隔（0 で止める）

    // 監視: 自動点検の間隔（0 で止める）、通知先の Webhook（Slack / Discord など。任意）
    monitorIntervalMs: int(env.MONITOR_INTERVAL_SEC, 300) * 1000,
    alertWebhookUrl: env.ALERT_WEBHOOK_URL ?? '',
    diskWarnPercent: int(env.DISK_WARN_PERCENT, 10), // 空き容量がこの割合を下回ったら知らせる

    // 運営者は 2段階認証を設定しないと運営メニューを使えない（0 で無効。開発時の確認用）
    requireAdmin2fa: env.ADMIN_REQUIRE_2FA !== '0',

    // サムネイルなしで投稿されたモデルに、サーバー側でサムネイルを自動作成する
    autoThumbnails: env.AUTO_THUMBNAILS !== '0',
    thumbnailTimeoutMs: int(env.THUMBNAIL_TIMEOUT_SEC, 60) * 1000,

    // メール内のリンクに使う公開 URL。リクエストの Host ヘッダーは信用しない。
    baseUrl: (env.BASE_URL ?? `http://localhost:${int(env.PORT, 3000)}`).replace(/\/+$/, ''),
    mailFrom: env.MAIL_FROM ?? `EmpathyWorld3D <no-reply@example.com>`,
    // 通報の通知を運営者アカウント以外にも送る宛先（共有の受付アドレスなど。カンマ区切り）
    adminNotifyEmails: (env.ADMIN_NOTIFY_EMAIL ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)),
    smtp: {
      host: env.SMTP_HOST ?? '',
      port: int(env.SMTP_PORT, 587),
      secure: env.SMTP_SECURE === '1',
      user: env.SMTP_USER ?? '',
      pass: env.SMTP_PASS ?? '',
    },
  };
  const merged = { ...config, ...overrides };
  merged.dbKey = overrides.dbKey ?? resolveDbKey(merged);
  // バックアップの暗号化キー。未設定なら DB の暗号化キーを使う（どちらも紛失すると復元できない）
  merged.backupKey = overrides.backupKey ?? (process.env.BACKUP_ENCRYPTION_KEY || merged.dbKey);
  if (merged.env === 'production') {
    if (!process.env.BASE_URL) throw new Error('本番環境では BASE_URL（例: https://empathyworld3d.example）の設定が必要です。');
    if (!merged.baseUrl.startsWith('https://')) {
      throw new Error('本番環境の BASE_URL は https:// で始まる必要があります。');
    }
    if (!merged.smtp.host && !merged.mailTransport) {
      throw new Error('本番環境では SMTP_HOST などメール送信の設定が必要です（メール確認・パスワード再設定に使います）。');
    }
  }
  return merged;
}

/**
 * データベース暗号化キーを決める。
 * - 本番: 環境変数 DB_ENCRYPTION_KEY が必須（キーは DB と別の場所で管理する）。
 * - 開発: 未設定ならプロジェクト直下の .dbkey（Git 管理外）に自動生成して使う。
 */
function resolveDbKey(config) {
  const fromEnv = process.env.DB_ENCRYPTION_KEY;
  if (fromEnv) {
    if (fromEnv.length < 32) throw new Error('DB_ENCRYPTION_KEY は32文字以上にしてください（例: openssl rand -hex 32）。');
    return fromEnv;
  }
  if (config.env === 'production') {
    throw new Error('本番環境では DB_ENCRYPTION_KEY（データベースの暗号化キー）の設定が必要です。');
  }
  const keyFile = path.join(config.root, '.dbkey');
  if (fs.existsSync(keyFile)) return fs.readFileSync(keyFile, 'utf8').trim();
  const key = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(keyFile, `${key}\n`, { mode: 0o600 });
  console.log(`開発用のデータベース暗号化キーを作成しました: ${keyFile}（紛失するとデータを読めなくなります）`);
  return key;
}
