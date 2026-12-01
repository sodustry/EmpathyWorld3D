import path from 'node:path';
import { Router } from 'express';
import { AUDIT_LABELS, audit } from '../audit.js';
import { twoFactorChangedMail } from '../mailer.js';
import { sendQuietly } from './auth.js';
import { disableTwoFactor } from './twofactor.js';
import { backupStatus } from '../backup.js';
import { destroyUserSessions, requireAdmin } from '../auth.js';
import { getReportReason } from '../catalog.js';
import { setSetting } from '../db.js';
import { removeQuietly } from '../files.js';
import { getModel, markDeleted } from '../models.js';

/**
 * 運営者向け機能（FR-01, FR-06）。
 * 運営方針は「そこまで厳しくしない」: 投稿は事前審査なしで即時公開し、
 * 通報を受けてから運営者が判断する。通報だけで自動的に非公開化はしない。
 */
export default function adminRoutes() {
  const router = Router();
  router.use(requireAdmin);

  const id = (v) => (/^\d+$/.test(String(v)) ? Number(v) : null);

  router.get('/', (req, res) => {
    const { db } = req.app.locals;
    const status = ['open', 'resolved', 'dismissed'].includes(req.query.status) ? req.query.status : 'open';
    const reports = db
      .prepare(
        `SELECT r.*, m.title AS model_title, m.moderation, m.visibility, m.deleted_at, m.user_id AS owner_id,
           o.display_name AS owner_name, rp.display_name AS reporter_name
         FROM reports r JOIN models m ON m.id = r.model_id JOIN users o ON o.id = m.user_id
         LEFT JOIN users rp ON rp.id = r.reporter_id
         WHERE r.status = ? ORDER BY r.created_at ${status === 'open' ? 'ASC' : 'DESC'} LIMIT 200`,
      )
      .all(status);
    const stats = {
      users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
      models: db.prepare('SELECT COUNT(*) AS n FROM models WHERE deleted_at IS NULL').get().n,
      hidden: db.prepare("SELECT COUNT(*) AS n FROM models WHERE moderation = 'hidden' AND deleted_at IS NULL").get().n,
      openReports: db.prepare("SELECT COUNT(*) AS n FROM reports WHERE status = 'open'").get().n,
    };
    const backup = backupStatus(db);
    const lastOk = backup.lastSuccess?.at ?? '';
    backup.failed = Boolean(backup.lastError && backup.lastError.at > lastOk);
    // 1日1回の想定なので、36時間以上成功していなければ注意を出す
    backup.stale = !lastOk || Date.now() - Date.parse(lastOk) > 36 * 3600_000;
    res.render('admin/index', { title: '運営: 通報一覧', reports, status, stats, getReportReason, backup });
  });

  router.get('/reports/:id', (req, res) => {
    const { db } = req.app.locals;
    const report = db
      .prepare(
        `SELECT r.*, rp.display_name AS reporter_name, h.display_name AS handler_name FROM reports r
         LEFT JOIN users rp ON rp.id = r.reporter_id LEFT JOIN users h ON h.id = r.handled_by WHERE r.id = ?`,
      )
      .get(id(req.params.id));
    if (!report) return res.status(404).render('error', { title: '通報が見つかりません', message: '' });
    const model = getModel(db, report.model_id);
    const owner = db.prepare('SELECT id, display_name, email, status, status_reason FROM users WHERE id = ?').get(model.user_id);
    const others = db.prepare('SELECT * FROM reports WHERE model_id = ? AND id != ? ORDER BY created_at DESC').all(model.id, report.id);
    res.render('admin/report', { title: `運営: 通報 #${report.id}`, report, model, owner, others, getReportReason });
  });

  /** 通報への対応。投稿の非公開化・削除・投稿者への連絡・アカウント制限を一度に行える。 */
  router.post('/reports/:id', async (req, res, next) => {
    try {
      const { db } = req.app.locals;
      const report = db.prepare('SELECT * FROM reports WHERE id = ?').get(id(req.params.id));
      if (!report) return res.status(404).render('error', { title: '通報が見つかりません', message: '' });
      const model = getModel(db, report.model_id);
      const decision = req.body.decision === 'dismiss' ? 'dismissed' : 'resolved';
      const modelAction = String(req.body.model_action ?? 'none');
      const note = String(req.body.note ?? '').trim().slice(0, 2000);
      const message = String(req.body.message ?? '').trim().slice(0, 5000);
      const userAction = String(req.body.user_action ?? 'none');

      if (modelAction === 'hide') await hideModel(req, model, note);
      if (modelAction === 'delete') await deleteModel(req, model, note);
      if (['restricted', 'suspended'].includes(userAction)) setUserStatus(req, model.user_id, userAction, note);
      if (message) sendMessage(req, model.user_id, `投稿「${model.title}」について運営からのご連絡`, message);

      db.prepare(
        `UPDATE reports SET status = ?, resolution = ?, handled_by = ?, handled_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
      ).run(decision, note, req.user.id, report.id);
      audit(db, req, {
        action: decision === 'dismissed' ? 'admin.report_dismiss' : 'admin.report_resolve',
        targetType: 'report',
        targetId: report.id,
        detail: { model: model.id, modelAction, userAction, note, messaged: Boolean(message) },
      });
      res.flash('success', `通報 #${report.id} を${decision === 'dismissed' ? '却下' : '対応済みに'}しました。`);
      res.redirect('/admin');
    } catch (err) {
      next(err);
    }
  });

  async function hideModel(req, model, note) {
    const { db } = req.app.locals;
    if (model.deleted_at || model.moderation === 'hidden') return;
    db.prepare(`UPDATE models SET moderation = 'hidden', moderation_note = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`).run(
      note,
      model.id,
    );
    audit(db, req, { action: 'admin.model_hide', targetType: 'model', targetId: model.id, detail: { note } });
  }

  async function deleteModel(req, model, note) {
    const { db, config } = req.app.locals;
    if (model.deleted_at) return;
    markDeleted(db, model.id);
    db.prepare('UPDATE models SET moderation_note = ? WHERE id = ?').run(note, model.id);
    await removeQuietly(model.stored_name && path.join(config.uploadDir, 'models', model.stored_name));
    await removeQuietly(model.thumbnail_name && path.join(config.uploadDir, 'thumbs', model.thumbnail_name));
    audit(db, req, { action: 'admin.model_delete', targetType: 'model', targetId: model.id, detail: { title: model.title, note } });
  }

  function setUserStatus(req, userId, status, reason) {
    const { db } = req.app.locals;
    const target = db.prepare('SELECT id, role, status FROM users WHERE id = ?').get(userId);
    if (!target || target.role === 'admin' || target.status === status) return;
    db.prepare(`UPDATE users SET status = ?, status_reason = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`).run(
      status,
      status === 'active' ? '' : reason,
      userId,
    );
    if (status === 'suspended') destroyUserSessions(db, userId);
    audit(db, req, { action: 'admin.user_status', targetType: 'user', targetId: userId, detail: { from: target.status, to: status, reason } });
  }

  function sendMessage(req, userId, subject, body) {
    const { db } = req.app.locals;
    db.prepare('INSERT INTO messages (user_id, sender_id, subject, body) VALUES (?, ?, ?, ?)').run(userId, req.user.id, subject, body);
    audit(db, req, { action: 'admin.message', targetType: 'user', targetId: userId, detail: { subject } });
  }

  // ---- モデル管理 ----
  router.get('/models', (req, res) => {
    const { db } = req.app.locals;
    const q = String(req.query.q ?? '').trim();
    const filter = ['hidden', 'private', 'deleted', 'all'].includes(req.query.filter) ? req.query.filter : 'all';
    const where = [];
    const params = [];
    if (q) {
      where.push('(m.title LIKE ? OR u.display_name LIKE ? OR CAST(m.id AS TEXT) = ?)');
      params.push(`%${q}%`, `%${q}%`, q);
    }
    if (filter === 'hidden') where.push("m.moderation = 'hidden' AND m.deleted_at IS NULL");
    if (filter === 'private') where.push("m.visibility = 'private' AND m.deleted_at IS NULL");
    if (filter === 'deleted') where.push('m.deleted_at IS NOT NULL');
    const models = db
      .prepare(
        `SELECT m.*, u.display_name AS author_name,
           (SELECT COUNT(*) FROM reports r WHERE r.model_id = m.id AND r.status = 'open') AS open_reports
         FROM models m JOIN users u ON u.id = m.user_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY m.created_at DESC LIMIT 200`,
      )
      .all(...params);
    res.render('admin/models', { title: '運営: モデル管理', models, q, filter });
  });

  router.post('/models/:id', async (req, res, next) => {
    try {
      const { db } = req.app.locals;
      const model = getModel(db, id(req.params.id));
      if (!model) return res.status(404).render('error', { title: 'モデルが見つかりません', message: '' });
      const note = String(req.body.note ?? '').trim().slice(0, 2000);
      const action = String(req.body.action ?? '');
      if (action === 'hide') await hideModel(req, model, note);
      else if (action === 'unhide' && !model.deleted_at) {
        db.prepare(`UPDATE models SET moderation = 'ok', moderation_note = '', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`).run(model.id);
        audit(db, req, { action: 'admin.model_unhide', targetType: 'model', targetId: model.id, detail: { note } });
      } else if (action === 'delete') await deleteModel(req, model, note);
      const message = String(req.body.message ?? '').trim().slice(0, 5000);
      if (message) sendMessage(req, model.user_id, `投稿「${model.title}」について運営からのご連絡`, message);
      res.flash('success', '操作を反映しました。');
      res.redirect(typeof req.body.back === 'string' && req.body.back.startsWith('/admin') ? req.body.back : '/admin/models');
    } catch (err) {
      next(err);
    }
  });

  // ---- ユーザー管理 ----
  router.get('/users', (req, res) => {
    const { db } = req.app.locals;
    const q = String(req.query.q ?? '').trim();
    const users = db
      .prepare(
        `SELECT u.id, u.email, u.display_name, u.role, u.status, u.status_reason, u.created_at, u.totp_enabled_at,
           (SELECT COUNT(*) FROM models m WHERE m.user_id = u.id AND m.deleted_at IS NULL) AS model_count
         FROM users u ${q ? 'WHERE u.email LIKE ? OR u.display_name LIKE ? OR CAST(u.id AS TEXT) = ?' : ''}
         ORDER BY u.created_at DESC LIMIT 200`,
      )
      .all(...(q ? [`%${q}%`, `%${q}%`, q] : []));
    res.render('admin/users', { title: '運営: ユーザー管理', users, q });
  });

  router.post('/users/:id', (req, res) => {
    const userId = id(req.params.id);
    const status = ['active', 'restricted', 'suspended'].includes(req.body.status) ? req.body.status : null;
    const reason = String(req.body.reason ?? '').trim().slice(0, 500);
    const message = String(req.body.message ?? '').trim().slice(0, 5000);
    if (status) setUserStatus(req, userId, status, reason);
    if (message) sendMessage(req, userId, '運営からのご連絡', message);
    if (req.body.reset_2fa === 'on') {
      // 認証アプリも予備コードも使えなくなった人のための解除（本人確認をしてから行う）
      const { db, config } = req.app.locals;
      const target = db.prepare('SELECT id, email, display_name, totp_enabled_at FROM users WHERE id = ?').get(userId);
      if (target?.totp_enabled_at && target.id !== req.user.id) {
        disableTwoFactor(db, target.id);
        destroyUserSessions(db, target.id);
        audit(db, req, { action: 'admin.2fa_reset', targetType: 'user', targetId: target.id, detail: { reason } });
        sendQuietly(req, twoFactorChangedMail(config, { to: target.email, name: target.display_name, enabled: false, byAdmin: true }));
      }
    }
    res.flash('success', 'ユーザーへの操作を反映しました。');
    res.redirect('/admin/users');
  });

  // ---- 稼働状況・エラー（監視） ----
  router.get('/status', (req, res) => {
    const { monitor, thumbnails } = req.app.locals;
    res.render('admin/status', {
      title: '運営: 稼働状況',
      snap: monitor.snapshot(),
      thumbnailQueue: thumbnails.queue.length + (thumbnails.running ? 1 : 0),
      webhook: Boolean(req.app.locals.config.alertWebhookUrl),
    });
  });

  router.get('/errors', (req, res) => {
    const { db } = req.app.locals;
    const show = req.query.show === 'resolved' ? 'resolved' : 'open';
    const errors = db
      .prepare(
        `SELECT * FROM error_logs WHERE resolved_at IS ${show === 'open' ? 'NULL' : 'NOT NULL'}
         ORDER BY last_seen DESC LIMIT 200`,
      )
      .all();
    res.render('admin/errors', { title: '運営: エラー', errors, show });
  });

  router.post('/errors/:id/resolve', (req, res) => {
    const { db } = req.app.locals;
    db.prepare("UPDATE error_logs SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(id(req.params.id));
    res.flash('success', '解決済みにしました。同じエラーがまた起きたら、もう一度お知らせします。');
    res.redirect('/admin/errors');
  });

  // ---- 監査ログ ----
  router.get('/audit', (req, res) => {
    const { db } = req.app.locals;
    const logs = db
      .prepare(
        `SELECT a.*, u.display_name AS actor_name FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
         ORDER BY a.id DESC LIMIT 300`,
      )
      .all();
    res.render('admin/audit', { title: '運営: 監査ログ', logs, AUDIT_LABELS });
  });

  // ---- お知らせ（障害・メンテナンス案内 NFR-03） ----
  router.post('/notice', (req, res) => {
    const { db } = req.app.locals;
    const notice = String(req.body.notice ?? '').trim().slice(0, 500);
    setSetting(db, 'site_notice', notice);
    audit(db, req, { action: 'admin.notice', targetType: 'site', detail: { notice } });
    res.flash('success', notice ? 'お知らせを掲載しました。' : 'お知らせを取り下げました。');
    res.redirect('/admin');
  });

  return router;
}
