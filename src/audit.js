/**
 * 管理者操作と重要な変更を記録する（NFR-01: 監査可能な形で記録）。
 */
export function audit(db, req, { action, targetType, targetId = null, detail = {} }) {
  db.prepare('INSERT INTO audit_logs (actor_id, action, target_type, target_id, detail, ip) VALUES (?, ?, ?, ?, ?, ?)').run(
    req?.user?.id ?? null,
    action,
    targetType,
    targetId,
    JSON.stringify(detail),
    req?.ip ?? '',
  );
}

export const AUDIT_LABELS = {
  'user.signup': 'アカウント作成',
  'user.login_failed': 'ログイン失敗',
  'user.email_verified': 'メールアドレス確認',
  'user.password_reset_requested': 'パスワード再設定の依頼',
  'user.password_reset': 'パスワード再設定',
  'user.email_change_requested': 'メールアドレス変更の申請',
  'user.email_change_cancelled': 'メールアドレス変更の取り消し',
  'user.email_change': 'メールアドレス変更',
  'user.notify_setting': '通報通知の設定変更',
  'user.profile_update': 'プロフィール更新',
  'user.password_change': 'パスワード変更',
  'user.delete': 'アカウント削除',
  'model.create': 'モデル投稿',
  'model.update': 'モデル編集',
  'model.visibility': '公開状態の変更',
  'model.license_change': '利用条件の変更',
  'model.thumbnail': 'サムネイルの差し替え',
  'model.delete': 'モデル削除',
  'report.create': '通報',
  'admin.model_hide': '運営: 公開停止',
  'admin.model_unhide': '運営: 公開停止の解除',
  'admin.model_delete': '運営: モデル削除',
  'admin.report_resolve': '運営: 通報対応完了',
  'admin.report_dismiss': '運営: 通報却下',
  'admin.user_status': '運営: アカウント状態変更',
  'admin.message': '運営: 投稿者へ連絡',
  'admin.notice': '運営: お知らせ更新',
};
