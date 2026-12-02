import path from 'node:path';
import { Router } from 'express';
import { audit } from '../audit.js';
import {
  EMAIL_RE,
  PASSWORD_MIN,
  destroySession,
  createSession,
  destroyUserSessions,
  hashPassword,
  requireLogin,
  verifyPassword,
} from '../auth.js';
import { transaction } from '../db.js';
import { removeQuietly } from '../files.js';
import { emailChangeConfirmMail, emailChangeRequestedMail, emailChangedMail, passwordChangedMail } from '../mailer.js';
import { listUserModels, markDeleted, openReportCount, userStorageUsed } from '../models.js';
import { cancelPendingTokens, consumeTokenRow, findPendingEmailChange, issueToken } from '../tokens.js';
import { makeLimiter, sendQuietly } from './auth.js';

function normalizeWebsite(value) {
  const v = String(value ?? '').trim();
  if (!v) return '';
  try {
    const url = new URL(v);
    return ['http:', 'https:'].includes(url.protocol) ? url.toString().slice(0, 300) : null;
  } catch {
    return null;
  }
}

export default function userRoutes() {
  const router = Router();

  router.get('/users/:id', (req, res) => {
    const { db } = req.app.locals;
    if (!/^\d+$/.test(req.params.id)) return res.status(404).render('error', { title: 'ユーザーが見つかりません', message: '' });
    const user = db.prepare('SELECT id, display_name, bio, website, status, created_at FROM users WHERE id = ?').get(Number(req.params.id));
    if (!user || (user.status === 'suspended' && req.user?.role !== 'admin')) {
      return res.status(404).render('error', { title: 'ユーザーが見つかりません', message: 'このユーザーは存在しないか、現在表示できません。' });
    }
    res.render('profile', { title: user.display_name, profile: user, models: listUserModels(db, user.id) });
  });

  router.get('/me/models', requireLogin, (req, res) => {
    const { db, config } = req.app.locals;
    const models = listUserModels(db, req.user.id, { includePrivate: true }).map((m) => ({
      ...m,
      openReports: openReportCount(db, m.id),
    }));
    res.render('my-models', {
      title: 'マイモデル',
      models,
      used: userStorageUsed(db, req.user.id),
      quota: config.userQuotaBytes,
    });
  });

  router.get('/me/messages', requireLogin, (req, res) => {
    const { db } = req.app.locals;
    const messages = db
      .prepare(
        `SELECT m.*, s.display_name AS sender_name FROM messages m LEFT JOIN users s ON s.id = m.sender_id
         WHERE m.user_id = ? ORDER BY m.created_at DESC LIMIT 100`,
      )
      .all(req.user.id);
    db.prepare("UPDATE messages SET read_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE user_id = ? AND read_at IS NULL").run(req.user.id);
    res.locals.unreadMessages = 0;
    res.render('messages', { title: 'お知らせ', messages });
  });

  const renderSettings = (req, res, status = 200, errors = [], values = null) =>
    res.status(status).render('settings', {
      title: 'アカウント設定',
      errors,
      values: values ?? { display_name: req.user.display_name, bio: req.user.bio, website: req.user.website },
      pendingEmail: findPendingEmailChange(req.app.locals.db, req.user.id),
    });

  router.get('/settings', requireLogin, (req, res) => renderSettings(req, res));

  // ---- 運営者: 通報通知メールの受け取り ----
  router.post('/settings/notifications', requireLogin, (req, res) => {
    const { db } = req.app.locals;
    if (req.user.role !== 'admin') {
      return res.status(403).render('error', { title: 'アクセスできません', message: 'この設定は運営者のみ利用できます。' });
    }
    const on = req.body.notify_reports === 'on' ? 1 : 0;
    db.prepare('UPDATE users SET notify_reports = ? WHERE id = ?').run(on, req.user.id);
    audit(db, req, { action: 'user.notify_setting', targetType: 'user', targetId: req.user.id, detail: { notify_reports: on } });
    res.flash('success', on ? '通報の通知メールを受け取るようにしました。' : '通報の通知メールを止めました。');
    res.redirect('/settings#notifications');
  });

  // ---- メールアドレスの変更 ----
  // 新しいアドレスに確認リンクを送り、開かれた時点で切り替える。古いアドレスにも通知する。
  const emailLimiter = makeLimiter({
    windowMs: 15 * 60_000,
    limit: 5,
    message: 'メールの送信回数が多すぎます。15分ほど待ってから再度お試しください。',
  });

  router.post('/settings/email', requireLogin, emailLimiter, async (req, res, next) => {
    try {
      const { db, config, mailer } = req.app.locals;
      const newEmail = String(req.body.new_email ?? '').trim();
      const fail = (message) => renderSettings(req, res, 400, [`メールアドレスの変更: ${message}`]);
      if (!EMAIL_RE.test(newEmail) || newEmail.length > 254) return fail('メールアドレスの形式が正しくありません。');
      if (newEmail.toLowerCase() === String(req.user.email).toLowerCase()) return fail('現在と同じメールアドレスです。');
      const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
      if (!(await verifyPassword(String(req.body.password ?? ''), row.password_hash))) return fail('パスワードが正しくありません。');
      if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(newEmail)) {
        return fail('このメールアドレスは別のアカウントで使われています。');
      }

      const token = issueToken(db, req.user.id, 'email_change', { newEmail });
      const url = `${config.baseUrl}/confirm-email-change?token=${encodeURIComponent(token)}`;
      try {
        await mailer.send(emailChangeConfirmMail(config, { to: newEmail, name: req.user.display_name, url }));
      } catch (err) {
        if (config.env !== 'test') console.error('確認メールの送信に失敗しました', err);
        cancelPendingTokens(db, req.user.id, 'email_change');
        return renderSettings(req, res, 502, ['メールアドレスの変更: 確認メールを送信できませんでした。アドレスを確かめて、時間をおいて再度お試しください。']);
      }
      await sendQuietly(req, emailChangeRequestedMail(config, { to: req.user.email, name: req.user.display_name, newEmail }));
      audit(db, req, { action: 'user.email_change_requested', targetType: 'user', targetId: req.user.id });
      res.flash('success', `${newEmail} に確認メールを送りました。メール内のリンクを開くと、メールアドレスの変更が完了します。`);
      res.redirect('/settings');
    } catch (err) {
      next(err);
    }
  });

  router.post('/settings/email/cancel', requireLogin, (req, res) => {
    const { db } = req.app.locals;
    const removed = cancelPendingTokens(db, req.user.id, 'email_change');
    if (removed) audit(db, req, { action: 'user.email_change_cancelled', targetType: 'user', targetId: req.user.id });
    res.flash('info', removed ? 'メールアドレスの変更を取り消しました。' : '取り消す手続きはありません。');
    res.redirect('/settings');
  });

  router.get('/confirm-email-change', async (req, res, next) => {
    try {
      const { db, config } = req.app.locals;
      const invalid = (message) =>
        res.status(400).render('error', { title: 'メールアドレスを変更できませんでした', message });
      const token = consumeTokenRow(db, req.query.token, 'email_change');
      if (!token) {
        return invalid('リンクの有効期限（24時間）が切れているか、既に使われているか、取り消されています。必要なら「アカウント設定」からもう一度手続きしてください。');
      }
      const user = db.prepare('SELECT id, email, display_name, status FROM users WHERE id = ?').get(token.user_id);
      if (!user || user.status === 'suspended') return invalid('このアカウントは現在利用できません。');
      if (db.prepare('SELECT 1 FROM users WHERE email = ? AND id != ?').get(token.new_email, user.id)) {
        return invalid('このメールアドレスは、手続きの後に別のアカウントで使われました。別のアドレスでもう一度手続きしてください。');
      }
      transaction(db, () => {
        db.prepare(
          `UPDATE users SET email = ?, email_verified_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
        ).run(token.new_email, user.id);
        // 古いアドレス宛てに送った再設定リンクなどは使えなくする
        cancelPendingTokens(db, user.id, 'email_change');
        cancelPendingTokens(db, user.id, 'reset');
        cancelPendingTokens(db, user.id, 'verify');
      });
      audit(db, req, { action: 'user.email_change', targetType: 'user', targetId: user.id, detail: { from: user.email, to: token.new_email } });
      await sendQuietly(req, emailChangedMail(config, { to: user.email, name: user.display_name, newEmail: token.new_email }));
      res.flash('success', `メールアドレスを ${token.new_email} に変更しました。今後は新しいアドレスでログインしてください。`);
      res.redirect(req.user?.id === user.id ? '/settings' : '/login');
    } catch (err) {
      next(err);
    }
  });

  router.post('/settings/profile', requireLogin, (req, res) => {
    const { db } = req.app.locals;
    const displayName = String(req.body.display_name ?? '').trim();
    const bio = String(req.body.bio ?? '').trim();
    const website = normalizeWebsite(req.body.website);
    const errors = [];
    if (displayName.length < 1 || displayName.length > 40) errors.push('表示名は1〜40文字で入力してください。');
    if (bio.length > 1000) errors.push('プロフィール文は1000文字以内で入力してください。');
    if (website === null) errors.push('Web サイトは http:// または https:// で始まる URL を入力してください。');
    if (errors.length) return renderSettings(req, res, 400, errors, { display_name: displayName, bio, website: req.body.website });
    db.prepare(
      `UPDATE users SET display_name = ?, bio = ?, website = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
    ).run(displayName, bio, website, req.user.id);
    audit(db, req, { action: 'user.profile_update', targetType: 'user', targetId: req.user.id });
    res.flash('success', 'プロフィールを更新しました。');
    res.redirect('/settings');
  });

  router.post('/settings/password', requireLogin, async (req, res, next) => {
    try {
      const { db } = req.app.locals;
      const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
      const current = String(req.body.current_password ?? '');
      const next1 = String(req.body.new_password ?? '');
      if (!(await verifyPassword(current, row.password_hash))) {
        return renderSettings(req, res, 400, ['現在のパスワードが正しくありません。']);
      }
      if (next1.length < PASSWORD_MIN || next1.length > 200) {
        return renderSettings(req, res, 400, [`新しいパスワードは${PASSWORD_MIN}文字以上で入力してください。`]);
      }
      db.prepare(`UPDATE users SET password_hash = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`).run(
        await hashPassword(next1),
        req.user.id,
      );
      audit(db, req, { action: 'user.password_change', targetType: 'user', targetId: req.user.id });
      // 他の端末のログインは切り、この端末は新しいセッションで続ける
      destroyUserSessions(db, req.user.id);
      createSession(db, req.app.locals.config, res, req.user.id);
      await sendQuietly(req, passwordChangedMail(req.app.locals.config, { to: req.user.email, name: req.user.display_name }));
      res.flash('success', 'パスワードを変更しました。ほかの端末ではログアウトされました。');
      res.redirect('/settings');
    } catch (err) {
      next(err);
    }
  });

  // NFR-05: 利用者自身によるアカウントとデータの削除
  router.post('/settings/delete', requireLogin, async (req, res, next) => {
    try {
      const { db, config } = req.app.locals;
      const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
      if (!(await verifyPassword(String(req.body.password ?? ''), row.password_hash))) {
        return renderSettings(req, res, 400, ['アカウント削除: パスワードが正しくありません。']);
      }
      const models = db.prepare('SELECT * FROM models WHERE user_id = ? AND deleted_at IS NULL').all(req.user.id);
      for (const m of models) {
        markDeleted(db, m.id);
        await removeQuietly(m.stored_name && path.join(config.uploadDir, 'models', m.stored_name));
        await removeQuietly(m.thumbnail_name && path.join(config.uploadDir, 'thumbs', m.thumbnail_name));
      }
      db.prepare(
        `UPDATE users SET email = ?, password_hash = '!', display_name = '退会したユーザー', bio = '', website = '',
           status = 'suspended', status_reason = '退会', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
      ).run(`deleted-${req.user.id}@deleted.invalid`, req.user.id);
      db.prepare('DELETE FROM messages WHERE user_id = ?').run(req.user.id);
      audit(db, req, { action: 'user.delete', targetType: 'user', targetId: req.user.id, detail: { models: models.length } });
      destroySession(db, config, req, res);
      destroyUserSessions(db, req.user.id);
      res.flash('info', 'アカウントと投稿したモデルを削除しました。ご利用ありがとうございました。');
      res.redirect('/');
    } catch (err) {
      next(err);
    }
  });

  return router;
}
