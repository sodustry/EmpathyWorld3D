import { getReportReason } from './catalog.js';
import { reportNotificationMail } from './mailer.js';
import { getModel } from './models.js';

// 同じモデルへの通報が続いたとき、通知を省略する期間
const DEDUPE_WINDOW_MS = 60 * 60_000;
// 急ぎで確認したい通報の理由
const URGENT_REASONS = new Set(['malware', 'copyright', 'portrait']);

/** 通報を受け取る宛先: 受信を止めていない有効な運営者 + 共有の通知先（ADMIN_NOTIFY_EMAIL）。 */
export function reportRecipients(db, config) {
  const admins = db
    .prepare(
      `SELECT email FROM users WHERE role = 'admin' AND status = 'active' AND notify_reports = 1
         AND email_verified_at IS NOT NULL`,
    )
    .all()
    .map((r) => r.email);
  const seen = new Set();
  return [...admins, ...config.adminNotifyEmails].filter((email) => {
    const key = email.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 新しい通報を運営者にメールで知らせる。送った宛先の数を返す。
 * 失敗しても通報の受け付け自体は成功させるため、例外は投げない。
 */
export async function notifyNewReport({ db, config, mailer }, reportId) {
  const report = db.prepare('SELECT * FROM reports WHERE id = ?').get(reportId);
  if (!report) return 0;
  // created_at は ISO 8601 形式（2026-12-01T06:51:15.123Z）なので文字列のまま比較できる
  const since = new Date(Date.now() - DEDUPE_WINDOW_MS).toISOString();
  const recent = db
    .prepare("SELECT 1 FROM reports WHERE model_id = ? AND id != ? AND status = 'open' AND created_at >= ?")
    .get(report.model_id, report.id, since);
  if (recent) return 0;

  const model = getModel(db, report.model_id);
  if (!model) return 0;
  const reporter = report.reporter_id
    ? db.prepare('SELECT display_name FROM users WHERE id = ?').get(report.reporter_id)
    : null;
  const recipients = reportRecipients(db, config);
  let sent = 0;
  for (const to of recipients) {
    try {
      // 運営者同士のアドレスが見えないよう、1通ずつ送る
      await mailer.send(
        reportNotificationMail(config, {
          to,
          report,
          model,
          reasonName: getReportReason(report.reason)?.name ?? report.reason,
          reporterName: reporter ? reporter.display_name : '未ログインの利用者',
          urgent: URGENT_REASONS.has(report.reason),
        }),
      );
      sent++;
    } catch (err) {
      if (config.env !== 'test') console.error('通報通知メールの送信に失敗しました', err);
    }
  }
  return sent;
}
