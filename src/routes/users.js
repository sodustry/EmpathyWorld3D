import path from 'node:path';
import { Router } from 'express';
import { audit } from '../audit.js';
import { PASSWORD_MIN, destroySession, destroyUserSessions, hashPassword, requireLogin, verifyPassword } from '../auth.js';
import { removeQuietly } from '../files.js';
import { passwordChangedMail } from '../mailer.js';
import { sendQuietly } from './auth.js';
import { listUserModels, markDeleted, openReportCount, userStorageUsed } from '../models.js';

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
    });

  router.get('/settings', requireLogin, (req, res) => renderSettings(req, res));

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
      await sendQuietly(req, passwordChangedMail(req.app.locals.config, { to: req.user.email, name: req.user.display_name }));
      res.flash('success', 'パスワードを変更しました。');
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
