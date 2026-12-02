// データの保存期間: 投稿したモデルは期限なく保存するが、アカウントごとに 1 か月に 1 回の更新（ログイン・利用）が必要。
// 期限の 7 日前に予告メールを送り、期限までに更新がなければ、その人のモデルを削除する（アカウントは残す）。
import path from 'node:path';
import { removeQuietly } from './files.js';
import { retentionWarningMail } from './mailer.js';
import { markDeleted } from './models.js';

const DAY = 86400_000;

export function retentionDeadline(renewedAt, config) {
  return new Date(Date.parse(renewedAt) + config.retentionDays * DAY);
}

function formatJst(date) {
  const jst = new Date(date.getTime() + 9 * 3600_000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${jst.getUTCFullYear()}年${jst.getUTCMonth() + 1}月${jst.getUTCDate()}日 ${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())}`;
}

/** 予告と削除を 1 回分行う。結果の件数を返す。 */
export async function runRetention({ db, config, mailer, now = Date.now(), log = console.log }) {
  const result = { warned: 0, deletedUsers: 0, deletedModels: 0 };
  // モデルを持っている人だけが対象（モデルがなければ消すものがない）
  const users = db
    .prepare(
      `SELECT u.id, u.email, u.display_name, u.renewed_at, u.retention_warned_at,
         (SELECT COUNT(*) FROM models m WHERE m.user_id = u.id AND m.deleted_at IS NULL) AS models
       FROM users u WHERE u.renewed_at IS NOT NULL`,
    )
    .all()
    .filter((u) => u.models > 0);

  for (const u of users) {
    const deadline = retentionDeadline(u.renewed_at, config).getTime();
    if (now >= deadline) {
      const models = db.prepare('SELECT * FROM models WHERE user_id = ? AND deleted_at IS NULL').all(u.id);
      for (const m of models) {
        markDeleted(db, m.id);
        await removeQuietly(m.stored_name && path.join(config.uploadDir, 'models', m.stored_name));
        await removeQuietly(m.thumbnail_name && path.join(config.uploadDir, 'thumbs', m.thumbnail_name));
      }
      db.prepare('INSERT INTO audit_logs (actor_id, action, target_type, target_id, detail, ip) VALUES (NULL, ?, ?, ?, ?, ?)').run(
        'system.retention_delete',
        'user',
        u.id,
        JSON.stringify({ models: models.length, renewedAt: u.renewed_at }),
        'system',
      );
      result.deletedUsers++;
      result.deletedModels += models.length;
      log(`保存期限切れのため、ユーザー #${u.id} のモデル ${models.length} 件を削除しました。`);
    } else if (now >= deadline - config.retentionWarnDays * DAY && !u.retention_warned_at) {
      try {
        await mailer.send(
          retentionWarningMail(config, { to: u.email, name: u.display_name, deadline: formatJst(new Date(deadline)), models: u.models }),
        );
        db.prepare("UPDATE users SET retention_warned_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(u.id);
        result.warned++;
      } catch (err) {
        log(`保存期限の予告メールを送れませんでした（ユーザー #${u.id}）: ${err?.message ?? err}`);
      }
    }
  }
  return result;
}

export function startRetentionJob(app) {
  const { config } = app.locals;
  if (!config.retentionIntervalMs) return null;
  const tick = () =>
    runRetention(app.locals).catch((err) => app.locals.monitor?.recordError(err, { source: 'job', path: 'retention' }));
  const timer = setInterval(tick, config.retentionIntervalMs);
  timer.unref();
  setTimeout(tick, 60_000).unref(); // 起動から 1 分後に 1 回
  return timer;
}
