/**
 * バックアップ（NFR-03）。
 *
 * 1回のバックアップで、DB（暗号化済み）とアップロードファイルを 1 つのアーカイブにまとめ、
 * さらにアーカイブ全体を AES-256-GCM で暗号化して backups/ に保存する。
 * 外部ストレージ（S3 互換）が設定されていれば、そこにも送る。
 *
 * ファイル形式（.ew3dbak）: "FW3DBK1" | salt(16) | iv(12) | 暗号文(tar.gz) | 認証タグ(16)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar';
import { getSetting, openDatabase, setSetting } from './db.js';
import { backupFailedMail } from './mailer.js';

// 形式の識別子と鍵導出の文字列は旧名（FreeWorld3D）時代のまま。変えると過去のバックアップを復元できなくなる
const MAGIC = Buffer.from('FW3DBK1');
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC.length + SALT_LEN + IV_LEN;
export const BACKUP_EXT = '.ew3dbak';
// 旧名時代のバックアップ（freeworld3d-*.fw3dbak）も世代管理の対象にする（並びはファイル名の日時で比べる）
const byTimestamp = (a, b) => a.replace(/^[a-z0-9]+-/, '').localeCompare(b.replace(/^[a-z0-9]+-/, ''));
const isBackupName = (name) => /^(empathyworld3d|freeworld3d)-.*\.(ew3dbak|fw3dbak)$/.test(name);

function deriveKey(secret, salt) {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(secret)), salt, 'freeworld3d-backup-v1', 32));
}

/** 流れてくるデータを暗号化し、先頭にヘッダー、末尾に認証タグを付ける。 */
function encryptStream(secret) {
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(secret, salt), iv);
  let headerSent = false;
  const header = () => {
    if (headerSent) return null;
    headerSent = true;
    return Buffer.concat([MAGIC, salt, iv]);
  };
  return new Transform({
    transform(chunk, _enc, cb) {
      const h = header();
      if (h) this.push(h);
      cb(null, cipher.update(chunk));
    },
    flush(cb) {
      const h = header();
      if (h) this.push(h);
      this.push(cipher.final());
      cb(null, cipher.getAuthTag());
    },
  });
}

function timestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

/**
 * バックアップを 1 つ作る。戻り値はアーカイブのパスとサイズ。
 * db を渡せば開いている接続を使い、渡さなければ自分で開いて閉じる。
 */
export async function createBackup(config, { db = null, now = new Date() } = {}) {
  fs.mkdirSync(config.backupDir, { recursive: true });
  const work = fs.mkdtempSync(path.join(config.backupDir, '.work-'));
  const archive = path.join(config.backupDir, `empathyworld3d-${timestamp(now)}${BACKUP_EXT}`);
  const partial = `${archive}.partial`;
  try {
    // DB は VACUUM INTO で整合性のとれたコピーを作る（DB 自体の暗号化はそのまま引き継がれる）
    const conn = db ?? openDatabase(config.dbPath, config.dbKey);
    try {
      conn.prepare('VACUUM INTO ?').run(path.join(work, 'empathyworld3d.db'));
    } finally {
      if (!db) conn.close();
    }
    fs.mkdirSync(config.uploadDir, { recursive: true });
    fs.cpSync(config.uploadDir, path.join(work, 'uploads'), { recursive: true });

    await pipeline(
      tar.create({ gzip: true, cwd: work, portable: true }, ['empathyworld3d.db', 'uploads']),
      encryptStream(config.backupKey),
      fs.createWriteStream(partial),
    );
    fs.renameSync(partial, archive);
    return { file: archive, name: path.basename(archive), size: fs.statSync(archive).size };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(partial, { force: true });
  }
}

/**
 * バックアップを復元用フォルダに展開する（稼働中のデータは書き換えない）。
 * 改ざん・破損・キー違いは展開前に検出してエラーにする。
 */
export async function restoreBackup(file, secret, outDir) {
  const { size } = fs.statSync(file);
  if (size < HEADER_LEN + TAG_LEN) throw new Error('バックアップファイルが壊れています（サイズが小さすぎます）。');
  const fd = fs.openSync(file, 'r');
  let header;
  let tag;
  try {
    header = Buffer.alloc(HEADER_LEN);
    fs.readSync(fd, header, 0, HEADER_LEN, 0);
    tag = Buffer.alloc(TAG_LEN);
    fs.readSync(fd, tag, 0, TAG_LEN, size - TAG_LEN);
  } finally {
    fs.closeSync(fd);
  }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('EmpathyWorld3D のバックアップファイルではありません。');
  const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_LEN);
  const iv = header.subarray(MAGIC.length + SALT_LEN);
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(secret, salt), iv);
  decipher.setAuthTag(tag);

  fs.mkdirSync(outDir, { recursive: true });
  if (fs.readdirSync(outDir).length > 0) throw new Error(`展開先のフォルダが空ではありません: ${outDir}`);
  const tmp = path.join(outDir, '.restore.tar.gz');
  try {
    try {
      await pipeline(fs.createReadStream(file, { start: HEADER_LEN, end: size - TAG_LEN - 1 }), decipher, fs.createWriteStream(tmp));
    } catch {
      throw new Error('バックアップを復号できませんでした。暗号化キーが違うか、ファイルが壊れています。');
    }
    await tar.extract({ file: tmp, cwd: outDir, strict: true });
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  // 旧名時代のバックアップは中の DB ファイル名が freeworld3d.db なので、新しい名前にそろえる
  const legacyDb = path.join(outDir, 'freeworld3d.db');
  const dbFile = path.join(outDir, 'empathyworld3d.db');
  if (!fs.existsSync(dbFile) && fs.existsSync(legacyDb)) fs.renameSync(legacyDb, dbFile);
  return { dbFile, uploadDir: path.join(outDir, 'uploads') };
}

/** 新しい順に keep 個を残して、古いローカルのバックアップを消す。 */
export function rotateLocal(dir, keep) {
  if (!fs.existsSync(dir)) return [];
  const files = fs
    .readdirSync(dir)
    .filter(isBackupName)
    .sort(byTimestamp);
  const removed = files.slice(0, Math.max(0, files.length - keep));
  for (const f of removed) fs.rmSync(path.join(dir, f), { force: true });
  return removed;
}

/** 外部ストレージで、新しい順に keep 個を残して古いものを消す。 */
export async function rotateRemote(storage, keep) {
  const items = (await storage.list())
    .filter((i) => isBackupName(path.posix.basename(i.key)))
    .sort((a, b) => byTimestamp(path.posix.basename(a.key), path.posix.basename(b.key)));
  const removed = items.slice(0, Math.max(0, items.length - keep)).map((i) => i.key);
  if (removed.length) await storage.remove(removed);
  return removed;
}

/**
 * S3 互換ストレージ（AWS S3 / Cloudflare R2 / Backblaze B2 / Wasabi / MinIO など）。
 * 設定がなければ null を返す（外部保存なし）。
 */
export async function createS3Storage(config) {
  const s3 = config.backupS3;
  if (!s3.bucket) return null;
  const { S3Client, ListObjectsV2Command, DeleteObjectsCommand } = await import('@aws-sdk/client-s3');
  const { Upload } = await import('@aws-sdk/lib-storage');
  const client = new S3Client({
    region: s3.region,
    endpoint: s3.endpoint || undefined,
    forcePathStyle: s3.forcePathStyle,
    credentials: s3.accessKeyId ? { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } : undefined,
    // 最近の AWS SDK は既定で CRC32 チェックサムを付けるが、R2・B2 など S3 互換サービスの多くが
    // 未対応でアップロードに失敗するため、必要な場合だけ付ける（AWS S3 でもこの設定で動く）
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const prefix = s3.prefix;
  return {
    description: `s3://${s3.bucket}/${prefix}`,
    async put(name, file) {
      const upload = new Upload({
        client,
        params: { Bucket: s3.bucket, Key: `${prefix}${name}`, Body: fs.createReadStream(file), ContentType: 'application/octet-stream' },
      });
      await upload.done();
      return `${prefix}${name}`;
    },
    async list() {
      const items = [];
      let token;
      do {
        const res = await client.send(new ListObjectsV2Command({ Bucket: s3.bucket, Prefix: prefix, ContinuationToken: token }));
        for (const o of res.Contents ?? []) items.push({ key: o.Key, size: o.Size, lastModified: o.LastModified });
        token = res.IsTruncated ? res.NextContinuationToken : undefined;
      } while (token);
      return items;
    },
    async remove(keys) {
      for (let i = 0; i < keys.length; i += 1000) {
        await client.send(
          new DeleteObjectsCommand({ Bucket: s3.bucket, Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })) } }),
        );
      }
    },
    destroy() {
      client.destroy();
    },
  };
}

/** バックアップの失敗を知らせる宛先: 有効な運営者 + 共有の通知先。 */
function failureRecipients(db, config) {
  const admins = db
    .prepare("SELECT email FROM users WHERE role = 'admin' AND status = 'active' AND email_verified_at IS NOT NULL")
    .all()
    .map((r) => r.email);
  return [...new Set([...admins, ...config.adminNotifyEmails])];
}

/**
 * バックアップを 1 回実行する（作成 → ローカルの世代管理 → 外部保存 → 外部の世代管理）。
 * 結果を settings に記録し、失敗したら運営者にメールで知らせる。
 */
export async function runBackup({ config, db, mailer, storage = undefined, now = new Date(), log = console.log }) {
  const started = Date.now();
  let remote = storage;
  let ownStorage = false;
  try {
    const result = await createBackup(config, { db, now });
    const removedLocal = rotateLocal(config.backupDir, config.backupKeep);
    let remoteKey = null;
    let removedRemote = [];
    if (remote === undefined) {
      remote = await createS3Storage(config);
      ownStorage = Boolean(remote);
    }
    if (remote) {
      remoteKey = await remote.put(result.name, result.file);
      removedRemote = await rotateRemote(remote, config.backupRemoteKeep);
    }
    const summary = {
      at: new Date().toISOString(),
      file: result.name,
      size: result.size,
      remote: remoteKey ? (remote.description ? `${remote.description}${result.name}` : remoteKey) : null,
      seconds: Math.round((Date.now() - started) / 100) / 10,
    };
    setSetting(db, 'backup_last_success', JSON.stringify(summary));
    setSetting(db, 'backup_last_error', '');
    log(
      `バックアップを作成しました: ${result.file}（${result.size} bytes）` +
        (remoteKey ? ` / 外部保存: ${summary.remote}` : ' / 外部保存: 未設定') +
        (removedLocal.length || removedRemote.length ? ` / 古いバックアップを削除: ローカル ${removedLocal.length}件・外部 ${removedRemote.length}件` : ''),
    );
    return { ok: true, ...summary };
  } catch (err) {
    const error = { at: new Date().toISOString(), message: String(err?.message ?? err) };
    setSetting(db, 'backup_last_error', JSON.stringify(error));
    log(`バックアップに失敗しました: ${error.message}`);
    for (const to of failureRecipients(db, config)) {
      try {
        await mailer.send(backupFailedMail(config, { to, message: error.message, at: error.at }));
      } catch {
        // 通知の失敗はログだけ残す
      }
    }
    return { ok: false, ...error };
  } finally {
    if (ownStorage) remote?.destroy?.();
  }
}

export function backupStatus(db) {
  const parse = (v) => {
    try {
      return v ? JSON.parse(v) : null;
    } catch {
      return null;
    }
  };
  return { lastSuccess: parse(getSetting(db, 'backup_last_success')), lastError: parse(getSetting(db, 'backup_last_error')) };
}

/** 指定したタイムゾーンで、次に HH:MM になるまでのミリ秒。 */
export function msUntilNext(time, timeZone, now = new Date()) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time).trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`BACKUP_TIME の形式が正しくありません（例: 03:00）: ${time}`);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const current = Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second);
  let diff = Number(m[1]) * 3600 + Number(m[2]) * 60 - current;
  if (diff <= 0) diff += 86400;
  return diff * 1000 - now.getMilliseconds();
}
