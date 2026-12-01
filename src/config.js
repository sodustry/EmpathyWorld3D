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
    siteName: env.SITE_NAME ?? 'FreeWorld3D',
    dataDir,
    dbPath: path.join(dataDir, 'freeworld3d.db'),
    uploadDir: path.join(dataDir, 'uploads'),
    tmpDir: path.join(dataDir, 'tmp'),
    backupDir: overrides.backupDir ?? env.BACKUP_DIR ?? path.join(ROOT, 'backups'),

    // 容量上限（NFR-02）。運用開始前に見直す。
    maxModelBytes: int(env.MAX_MODEL_MB, 100) * 1024 * 1024,
    maxThumbnailBytes: int(env.MAX_THUMBNAIL_MB, 5) * 1024 * 1024,
    userQuotaBytes: int(env.USER_QUOTA_MB, 1024) * 1024 * 1024,

    // ClamAV (clamd) を使う場合のみ設定する。未設定なら組み込み検査のみ。
    clamdHost: env.CLAMD_HOST ?? '',
    clamdPort: int(env.CLAMD_PORT, 3310),

    // HTTPS 終端はリバースプロキシで行う前提。本番では Cookie を Secure にする。
    secureCookies: env.NODE_ENV === 'production',
    trustProxy: env.TRUST_PROXY ?? (env.NODE_ENV === 'production' ? '1' : ''),

    // メンテナンス時は true にすると閲覧以外を停止して案内を表示する（NFR-03）。
    maintenance: env.MAINTENANCE_MODE === '1',

    // 不正利用対策のレート制限。テストでは無効化できる。
    rateLimit: env.DISABLE_RATE_LIMIT !== '1',

    contactEmail: env.CONTACT_EMAIL ?? 'support@example.com',
  };
  return { ...config, ...overrides };
}
