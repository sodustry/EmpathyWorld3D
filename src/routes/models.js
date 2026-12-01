import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { audit } from '../audit.js';
import { requireCanPost, verifyCsrf } from '../auth.js';
import { getCategory, getFormat, getLicense, getReportReason } from '../catalog.js';
import { UploadRejected, formatBytes, removeQuietly, validateModelFile, validateThumbnail } from '../files.js';
import {
  canManage,
  canView,
  createModel,
  getModel,
  isPubliclyVisible,
  markDeleted,
  parseTags,
  popularTags,
  searchPublicModels,
  updateModel,
  userStorageUsed,
} from '../models.js';
import { notifyNewReport } from '../notify.js';
import { makeLimiter } from './auth.js';

const THUMB_TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

function wantsJson(req) {
  return (req.get('accept') ?? '').includes('application/json');
}

function parseId(value) {
  return /^\d+$/.test(String(value)) ? Number(value) : null;
}

function notFound(res) {
  return res.status(404).render('error', {
    title: 'モデルが見つかりません',
    message: 'このモデルは存在しないか、非公開・削除済み・公開停止中のため表示できません。',
  });
}

function collectFields(body) {
  return {
    title: String(body.title ?? '').trim(),
    description: String(body.description ?? '').trim(),
    category: String(body.category ?? ''),
    license: String(body.license ?? ''),
    tagsText: String(body.tags ?? ''),
    visibility: body.visibility === 'public' ? 'public' : 'private',
    rightsConfirm: body.rights_confirm === 'on',
    termsAgree: body.terms_agree === 'on',
  };
}

function validateFields(fields) {
  const errors = [];
  if (fields.title.length < 1 || fields.title.length > 100) errors.push('タイトルは1〜100文字で入力してください。');
  if (fields.description.length > 5000) errors.push('説明は5000文字以内で入力してください。');
  if (!getCategory(fields.category)) errors.push('カテゴリを選択してください。');
  if (!getLicense(fields.license)) errors.push('利用条件（ライセンス）を選択してください。');
  return errors;
}

/** multer をラップし、サイズ超過などを利用者向けの理由に変換する。 */
function uploadMiddleware(config) {
  const storage = multer.diskStorage({
    destination: config.tmpDir,
    filename: (req, file, cb) => cb(null, `${crypto.randomBytes(16).toString('hex')}.upload`),
  });
  const upload = multer({
    storage,
    limits: { fileSize: config.maxModelBytes, files: 2, fields: 30, fieldSize: 64 * 1024 },
  }).fields([
    { name: 'model', maxCount: 1 },
    { name: 'thumbnail', maxCount: 1 },
  ]);
  return (req, res, next) =>
    upload(req, res, (err) => {
      if (!err) return next();
      const files = Object.values(req.files ?? {}).flat();
      Promise.all(files.map((f) => removeQuietly(f.path))).finally(() => {
        if (err.code === 'LIMIT_FILE_SIZE') {
          req.uploadError = new UploadRejected(`ファイルサイズが上限（${formatBytes(config.maxModelBytes)}）を超えています。`, { status: 413 });
        } else if (err instanceof multer.MulterError) {
          req.uploadError = new UploadRejected('アップロードされたデータの形式が正しくありません。');
        } else {
          return next(err);
        }
        req.files = {};
        next();
      });
    });
}

async function moveInto(src, dir, ext) {
  const name = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
  await fs.promises.rename(src, path.join(dir, name));
  return name;
}

export default function modelRoutes() {
  const router = Router();
  const uploadLimiter = makeLimiter({
    windowMs: 60 * 60_000,
    limit: 30,
    message: '短時間に多くのアップロードが行われました。しばらく待ってから再度お試しください。',
  });
  const reportLimiter = makeLimiter({
    windowMs: 60 * 60_000,
    limit: 20,
    message: '短時間に多くの通報が行われました。しばらく待ってから再度お試しください。',
  });

  let upload;
  router.use((req, res, next) => {
    upload ??= uploadMiddleware(req.app.locals.config);
    next();
  });
  const runUpload = (req, res, next) => upload(req, res, next);

  // ---- 一覧・検索 (FR-04) ----
  router.get('/', (req, res) => {
    const { db } = req.app.locals;
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const filters = {
      q: String(req.query.q ?? '').slice(0, 100),
      category: getCategory(req.query.category) ? String(req.query.category) : '',
      tag: String(req.query.tag ?? '').slice(0, 30),
      sort: req.query.sort === 'popular' ? 'popular' : 'new',
    };
    const result = searchPublicModels(db, { ...filters, page });
    const searching = Boolean(filters.q || filters.category || filters.tag);
    res.render('index', {
      title: searching ? '検索結果' : '',
      filters,
      result,
      searching,
      tags: popularTags(db),
    });
  });

  // ---- 投稿 (FR-02) ----
  const renderUpload = (req, res, status, errors, values = {}) => {
    const { db, config } = req.app.locals;
    if (wantsJson(req)) return res.status(status).json({ ok: false, errors });
    res.status(status).render('upload', {
      title: 'モデルを投稿',
      errors,
      values,
      used: userStorageUsed(db, req.user.id),
      quota: config.userQuotaBytes,
    });
  };

  router.get('/upload', requireCanPost, (req, res) => renderUpload(req, res, 200, [], { visibility: 'public' }));

  router.post('/upload', requireCanPost, uploadLimiter, runUpload, async (req, res, next) => {
    const { db, config } = req.app.locals;
    const modelFile = req.files?.model?.[0];
    const thumbFile = req.files?.thumbnail?.[0];
    const cleanup = () => Promise.all([removeQuietly(modelFile?.path), removeQuietly(thumbFile?.path)]);
    const fields = collectFields(req.body ?? {});
    const values = { ...fields, tags: fields.tagsText };
    try {
      if (!verifyCsrf(req)) {
        await cleanup();
        return renderUpload(req, res, 403, ['ページの有効期限が切れました。ページを再読み込みしてから、もう一度お試しください。'], values);
      }
      if (req.uploadError) throw req.uploadError;

      const errors = validateFields(fields);
      if (!fields.rightsConfirm) {
        errors.push('アップロードするモデルの権利を保有している（または公開・利用許諾に必要な権限がある）ことの確認が必要です。');
      }
      if (!fields.termsAgree) errors.push('選択した利用条件で公開することへの同意が必要です。');
      if (!modelFile) errors.push('モデルファイルを選択してください。');
      if (errors.length) {
        await cleanup();
        return renderUpload(req, res, 400, errors, values);
      }

      const used = userStorageUsed(db, req.user.id);
      if (used + modelFile.size > config.userQuotaBytes) {
        throw new UploadRejected(
          `保存容量の上限（${formatBytes(config.userQuotaBytes)}）を超えるため投稿できません。現在の使用量: ${formatBytes(used)}。不要なモデルを削除してから再度お試しください。`,
          { status: 413 },
        );
      }

      const checked = await validateModelFile(modelFile.path, modelFile.originalname, config);
      const thumbExt = thumbFile ? await validateThumbnail(thumbFile.path, config) : null;

      const storedName = await moveInto(modelFile.path, path.join(config.uploadDir, 'models'), checked.format);
      const thumbnailName = thumbFile ? await moveInto(thumbFile.path, path.join(config.uploadDir, 'thumbs'), thumbExt) : null;
      const id = createModel(db, {
        userId: req.user.id,
        title: fields.title,
        description: fields.description,
        category: fields.category,
        license: fields.license,
        tags: parseTags(fields.tagsText),
        fileName: path.basename(modelFile.originalname).slice(0, 200),
        storedName,
        format: checked.format,
        size: checked.size,
        thumbnailName,
        visibility: fields.visibility,
      });
      audit(db, req, {
        action: 'model.create',
        targetType: 'model',
        targetId: id,
        detail: { title: fields.title, license: fields.license, visibility: fields.visibility, size: checked.size },
      });
      // サムネイルがなければ、サーバー側で自動作成する（応答は待たせない）
      if (!thumbnailName && config.autoThumbnails) req.app.locals.thumbnails.enqueue(id);
      res.flash('success', fields.visibility === 'public' ? 'モデルを公開しました。' : 'モデルを非公開で保存しました。準備ができたら公開してください。');
      if (wantsJson(req)) return res.json({ ok: true, id, redirect: `/models/${id}` });
      res.redirect(`/models/${id}`);
    } catch (err) {
      await cleanup();
      if (err instanceof UploadRejected) return renderUpload(req, res, err.status, [err.message], values);
      next(err);
    }
  });

  // ---- 詳細 (FR-03, FR-04) ----
  router.get('/models/:id', (req, res) => {
    const { db } = req.app.locals;
    const id = parseId(req.params.id);
    const model = id && getModel(db, id);
    if (!canView(model, req.user)) return notFound(res);
    const author = db.prepare('SELECT id, display_name, bio FROM users WHERE id = ?').get(model.user_id);
    const reports =
      req.user?.role === 'admin'
        ? db.prepare('SELECT * FROM reports WHERE model_id = ? ORDER BY created_at DESC').all(model.id)
        : [];
    res.render('model', {
      title: model.title,
      model,
      author,
      license: getLicense(model.license),
      format: getFormat(model.file_format),
      isOwner: canManage(model, req.user),
      isPublic: isPubliclyVisible(model),
      reports,
    });
  });

  const canDownload = (model, user) => {
    if (!model || !model.stored_name) return false;
    if (user?.role === 'admin') return true;
    if (isPubliclyVisible(model)) return true;
    return Boolean(user && user.id === model.user_id && model.moderation === 'ok' && !model.deleted_at);
  };

  const sendModelFile = (req, res, model, asAttachment) => {
    const { config } = req.app.locals;
    res.set('Content-Type', 'application/octet-stream');
    res.set('Cache-Control', 'private, no-cache');
    const options = { root: path.join(config.uploadDir, 'models'), dotfiles: 'deny' };
    if (asAttachment) {
      res.attachment(model.file_name);
    }
    res.sendFile(model.stored_name, options, (err) => {
      if (err && !res.headersSent) notFound(res);
    });
  };

  // ---- ダウンロード (FR-05) ----
  router.get('/models/:id/download', (req, res) => {
    const { db } = req.app.locals;
    const id = parseId(req.params.id);
    const model = id && getModel(db, id);
    if (!canDownload(model, req.user)) return notFound(res);
    if (isPubliclyVisible(model) && req.user?.id !== model.user_id) {
      db.prepare('UPDATE models SET download_count = download_count + 1 WHERE id = ?').run(model.id);
    }
    sendModelFile(req, res, model, true);
  });

  // プレビュー用（ダウンロード数には数えない）
  router.get('/models/:id/file', (req, res) => {
    const { db } = req.app.locals;
    const id = parseId(req.params.id);
    const model = id && getModel(db, id);
    if (!canDownload(model, req.user)) return notFound(res);
    sendModelFile(req, res, model, false);
  });

  router.get('/models/:id/thumbnail', (req, res) => {
    const { db, config } = req.app.locals;
    const id = parseId(req.params.id);
    const model = id && getModel(db, id);
    if (!canView(model, req.user) || !model.thumbnail_name) {
      return res.redirect(302, '/static/img/no-thumbnail.svg');
    }
    const ext = path.extname(model.thumbnail_name).slice(1);
    res.type(THUMB_TYPES[ext] ?? 'application/octet-stream');
    res.set('Cache-Control', 'private, max-age=300');
    res.sendFile(model.thumbnail_name, { root: path.join(config.uploadDir, 'thumbs'), dotfiles: 'deny' }, (err) => {
      if (err && !res.headersSent) res.redirect(302, '/static/img/no-thumbnail.svg');
    });
  });

  // ---- 編集・公開状態・削除 (FR-02) ----
  const loadOwned = (req, res) => {
    const { db } = req.app.locals;
    const id = parseId(req.params.id);
    const model = id && getModel(db, id);
    if (!model || model.deleted_at) {
      notFound(res);
      return null;
    }
    if (!canManage(model, req.user)) {
      res.status(403).render('error', { title: '操作できません', message: 'このモデルを編集できるのは投稿者本人のみです。' });
      return null;
    }
    return model;
  };

  const renderEdit = (req, res, model, status, errors, values) => {
    if (wantsJson(req)) return res.status(status).json({ ok: false, errors });
    res.status(status).render('edit', { title: `${model.title} を編集`, model, errors, values });
  };

  router.get('/models/:id/edit', requireCanPost, (req, res) => {
    const model = loadOwned(req, res);
    if (!model) return;
    renderEdit(req, res, model, 200, [], {
      title: model.title,
      description: model.description,
      category: model.category,
      license: model.license,
      tags: model.tags.join(', '),
      visibility: model.visibility,
    });
  });

  router.post('/models/:id/edit', requireCanPost, runUpload, async (req, res, next) => {
    const { db, config } = req.app.locals;
    const thumbFile = req.files?.thumbnail?.[0];
    const strayModel = req.files?.model?.[0];
    const cleanup = () => Promise.all([removeQuietly(thumbFile?.path), removeQuietly(strayModel?.path)]);
    const model = loadOwned(req, res);
    if (!model) return cleanup();
    const fields = collectFields(req.body ?? {});
    const values = { ...fields, tags: fields.tagsText };
    try {
      if (!verifyCsrf(req)) {
        await cleanup();
        return renderEdit(req, res, model, 403, ['ページの有効期限が切れました。再読み込みしてからお試しください。'], values);
      }
      if (req.uploadError) throw req.uploadError;
      const errors = validateFields(fields);
      if (fields.license !== model.license && !fields.termsAgree) {
        errors.push('利用条件を変更する場合は、変更後の利用条件で公開することへの同意が必要です。');
      }
      if (fields.visibility === 'public' && !model.rights_confirmed_at) {
        errors.push('権利確認が完了していないため公開できません。');
      }
      if (errors.length) {
        await cleanup();
        return renderEdit(req, res, model, 400, errors, values);
      }
      const thumbExt = thumbFile ? await validateThumbnail(thumbFile.path, config) : null;
      const thumbnailName = thumbFile ? await moveInto(thumbFile.path, path.join(config.uploadDir, 'thumbs'), thumbExt) : null;
      await removeQuietly(strayModel?.path);
      updateModel(db, model.id, {
        title: fields.title,
        description: fields.description,
        category: fields.category,
        license: fields.license,
        visibility: fields.visibility,
        thumbnailName,
        tags: parseTags(fields.tagsText),
      });
      if (thumbnailName) {
        db.prepare('UPDATE models SET thumbnail_auto = 0, thumbnail_failed_at = NULL WHERE id = ?').run(model.id);
      }
      if (thumbnailName && model.thumbnail_name) {
        await removeQuietly(path.join(config.uploadDir, 'thumbs', model.thumbnail_name));
      }
      audit(db, req, { action: 'model.update', targetType: 'model', targetId: model.id, detail: { title: fields.title } });
      if (fields.license !== model.license) {
        audit(db, req, {
          action: 'model.license_change',
          targetType: 'model',
          targetId: model.id,
          detail: { from: model.license, to: fields.license },
        });
      }
      if (fields.visibility !== model.visibility) {
        audit(db, req, {
          action: 'model.visibility',
          targetType: 'model',
          targetId: model.id,
          detail: { from: model.visibility, to: fields.visibility },
        });
      }
      res.flash('success', '変更を保存しました。');
      if (wantsJson(req)) return res.json({ ok: true, id: model.id, redirect: `/models/${model.id}` });
      res.redirect(`/models/${model.id}`);
    } catch (err) {
      await cleanup();
      if (err instanceof UploadRejected) return renderEdit(req, res, model, err.status, [err.message], values);
      next(err);
    }
  });

  router.post('/models/:id/visibility', requireCanPost, (req, res) => {
    const { db } = req.app.locals;
    const model = loadOwned(req, res);
    if (!model) return;
    const visibility = req.body.visibility === 'public' ? 'public' : 'private';
    if (visibility === 'public' && !model.rights_confirmed_at) {
      res.flash('error', '権利確認が完了していないため公開できません。編集画面から確認してください。');
      return res.redirect(`/models/${model.id}`);
    }
    db.prepare(`UPDATE models SET visibility = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`).run(
      visibility,
      model.id,
    );
    audit(db, req, { action: 'model.visibility', targetType: 'model', targetId: model.id, detail: { from: model.visibility, to: visibility } });
    res.flash('success', visibility === 'public' ? 'モデルを公開しました。' : 'モデルを非公開にしました。');
    res.redirect(safeBack(req.body.back, `/models/${model.id}`));
  });

  // 削除は投稿制限中でも行えるようにする（自分のデータを消す権利を妨げない）。
  router.post('/models/:id/delete', async (req, res, next) => {
    try {
      if (!req.user) return res.redirect('/login');
      const { db, config } = req.app.locals;
      const model = loadOwned(req, res);
      if (!model) return;
      markDeleted(db, model.id);
      await removeQuietly(model.stored_name && path.join(config.uploadDir, 'models', model.stored_name));
      await removeQuietly(model.thumbnail_name && path.join(config.uploadDir, 'thumbs', model.thumbnail_name));
      audit(db, req, { action: 'model.delete', targetType: 'model', targetId: model.id, detail: { title: model.title } });
      res.flash('success', `「${model.title}」を削除しました。`);
      res.redirect('/me/models');
    } catch (err) {
      next(err);
    }
  });

  // ---- サムネイルの差し替え（詳細画面の 3D プレビューから撮影した画像など） ----
  router.post('/models/:id/thumbnail', requireCanPost, runUpload, async (req, res, next) => {
    const { db, config } = req.app.locals;
    const thumbFile = req.files?.thumbnail?.[0];
    const strayModel = req.files?.model?.[0];
    const cleanup = () => Promise.all([removeQuietly(thumbFile?.path), removeQuietly(strayModel?.path)]);
    const fail = async (status, message) => {
      await cleanup();
      return res.status(status).json({ ok: false, errors: [message] });
    };
    try {
      const model = loadOwned(req, res);
      if (!model) return cleanup();
      if (!verifyCsrf(req)) return fail(403, 'ページの有効期限が切れました。再読み込みしてからお試しください。');
      if (req.uploadError) return fail(req.uploadError.status, req.uploadError.message);
      if (!thumbFile) return fail(400, 'サムネイル画像がありません。');
      const ext = await validateThumbnail(thumbFile.path, config);
      const name = await moveInto(thumbFile.path, path.join(config.uploadDir, 'thumbs'), ext);
      await removeQuietly(strayModel?.path);
      db.prepare(
        `UPDATE models SET thumbnail_name = ?, thumbnail_auto = 0, thumbnail_failed_at = NULL,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
      ).run(name, model.id);
      if (model.thumbnail_name) await removeQuietly(path.join(config.uploadDir, 'thumbs', model.thumbnail_name));
      audit(db, req, { action: 'model.thumbnail', targetType: 'model', targetId: model.id });
      res.json({ ok: true, url: `/models/${model.id}/thumbnail?v=${Date.now()}` });
    } catch (err) {
      await cleanup();
      if (err instanceof UploadRejected) return res.status(err.status).json({ ok: false, errors: [err.message] });
      next(err);
    }
  });

  // ---- 通報 (FR-06) ----
  router.post('/models/:id/report', reportLimiter, (req, res) => {
    const { db } = req.app.locals;
    const id = parseId(req.params.id);
    const model = id && getModel(db, id);
    if (!canView(model, req.user)) return notFound(res);
    const reason = getReportReason(String(req.body.reason ?? ''));
    const details = String(req.body.details ?? '').trim().slice(0, 2000);
    const contact = String(req.body.contact ?? '').trim().slice(0, 200);
    if (!reason) {
      res.flash('error', '通報の理由を選択してください。');
      return res.redirect(`/models/${model.id}#report`);
    }
    const result = db
      .prepare('INSERT INTO reports (model_id, reporter_id, reason, details, contact) VALUES (?, ?, ?, ?, ?)')
      .run(model.id, req.user?.id ?? null, reason.id, details, contact);
    const reportId = Number(result.lastInsertRowid);
    audit(db, req, { action: 'report.create', targetType: 'report', targetId: reportId, detail: { model: model.id, reason: reason.id } });
    res.flash('success', '通報を受け付けました。運営が内容を確認し、必要に応じて対応します。ご協力ありがとうございます。');
    res.redirect(`/models/${model.id}`);
    // 運営者へのメール通知は、通報した人を待たせないよう応答の後で送る
    notifyNewReport(req.app.locals, reportId).catch((err) => {
      if (req.app.locals.config.env !== 'test') console.error('通報通知に失敗しました', err);
    });
  });

  return router;
}

function safeBack(value, fallback) {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') ? value : fallback;
}
