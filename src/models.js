import { transaction } from './db.js';

/**
 * 公開モデルとして一覧・検索・ダウンロードに出してよい条件。
 * 非公開・削除済み・運営による公開停止・利用停止アカウントのモデルは除外する（受け入れ基準）。
 */
export const PUBLIC_CONDITION = `m.visibility = 'public' AND m.moderation = 'ok' AND m.deleted_at IS NULL AND u.status != 'suspended'`;

const MODEL_COLUMNS = `m.*, u.display_name AS author_name, u.status AS author_status`;

export function isPubliclyVisible(model) {
  return (
    model.visibility === 'public' &&
    model.moderation === 'ok' &&
    !model.deleted_at &&
    model.author_status !== 'suspended'
  );
}

/** 詳細・プレビューを見てよいか。投稿者本人と運営者は非公開モデルも見られる。 */
export function canView(model, user) {
  if (!model) return false;
  if (user?.role === 'admin') return true;
  if (model.deleted_at) return false;
  if (user && user.id === model.user_id) return true;
  return isPubliclyVisible(model);
}

export function canManage(model, user) {
  return Boolean(model && user && !model.deleted_at && user.id === model.user_id);
}

/** タグ文字列（カンマ・空白区切り）を正規化する。 */
export function parseTags(input) {
  const raw = String(input ?? '')
    .split(/[,、，\s#]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0 && t.length <= 30);
  return [...new Set(raw)].slice(0, 15);
}

function attachTags(db, models) {
  if (models.length === 0) return models;
  const ids = models.map((m) => m.id);
  const rows = db
    .prepare(`SELECT model_id, tag FROM model_tags WHERE model_id IN (${ids.map(() => '?').join(',')}) ORDER BY tag`)
    .all(...ids);
  const byModel = new Map();
  for (const r of rows) {
    if (!byModel.has(r.model_id)) byModel.set(r.model_id, []);
    byModel.get(r.model_id).push(r.tag);
  }
  for (const m of models) m.tags = byModel.get(m.id) ?? [];
  return models;
}

export function getModel(db, id) {
  const model = db
    .prepare(`SELECT ${MODEL_COLUMNS} FROM models m JOIN users u ON u.id = m.user_id WHERE m.id = ?`)
    .get(id);
  if (!model) return null;
  return attachTags(db, [{ ...model }])[0];
}

function escapeLike(s) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** FR-04: キーワード・カテゴリ・タグで公開モデルを検索する。 */
export function searchPublicModels(db, { q = '', category = '', tag = '', sort = 'new', page = 1, perPage = 24 } = {}) {
  const where = [PUBLIC_CONDITION];
  const params = [];
  const keywords = String(q).trim().split(/\s+/).filter(Boolean).slice(0, 8);
  for (const kw of keywords) {
    const like = `%${escapeLike(kw)}%`;
    where.push(`(m.title LIKE ? ESCAPE '\\' OR m.description LIKE ? ESCAPE '\\' OR u.display_name LIKE ? ESCAPE '\\'
      OR EXISTS (SELECT 1 FROM model_tags t WHERE t.model_id = m.id AND t.tag LIKE ? ESCAPE '\\'))`);
    params.push(like, like, like, like.toLowerCase());
  }
  if (category) {
    where.push('m.category = ?');
    params.push(category);
  }
  if (tag) {
    where.push('EXISTS (SELECT 1 FROM model_tags t WHERE t.model_id = m.id AND t.tag = ?)');
    params.push(String(tag).toLowerCase());
  }
  const order = sort === 'popular' ? 'm.download_count DESC, m.created_at DESC' : 'm.created_at DESC, m.id DESC';
  const whereSql = where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) AS n FROM models m JOIN users u ON u.id = m.user_id WHERE ${whereSql}`).get(...params).n;
  const offset = (Math.max(1, page) - 1) * perPage;
  const items = db
    .prepare(
      `SELECT ${MODEL_COLUMNS} FROM models m JOIN users u ON u.id = m.user_id WHERE ${whereSql} ORDER BY ${order} LIMIT ? OFFSET ?`,
    )
    .all(...params, perPage, offset)
    .map((r) => ({ ...r }));
  return { items: attachTags(db, items), total, page: Math.max(1, page), pages: Math.max(1, Math.ceil(total / perPage)) };
}

export function popularTags(db, limit = 20) {
  return db
    .prepare(
      `SELECT t.tag, COUNT(*) AS n FROM model_tags t JOIN models m ON m.id = t.model_id JOIN users u ON u.id = m.user_id
       WHERE ${PUBLIC_CONDITION} GROUP BY t.tag ORDER BY n DESC, t.tag LIMIT ?`,
    )
    .all(limit);
}

export function listUserModels(db, userId, { includePrivate = false } = {}) {
  const where = includePrivate ? 'm.user_id = ? AND m.deleted_at IS NULL' : `m.user_id = ? AND ${PUBLIC_CONDITION}`;
  const items = db
    .prepare(`SELECT ${MODEL_COLUMNS} FROM models m JOIN users u ON u.id = m.user_id WHERE ${where} ORDER BY m.created_at DESC`)
    .all(userId)
    .map((r) => ({ ...r }));
  return attachTags(db, items);
}

export function userStorageUsed(db, userId) {
  return db.prepare('SELECT COALESCE(SUM(file_size), 0) AS n FROM models WHERE user_id = ? AND deleted_at IS NULL').get(userId).n;
}

export function setTags(db, modelId, tags) {
  db.prepare('DELETE FROM model_tags WHERE model_id = ?').run(modelId);
  const insert = db.prepare('INSERT OR IGNORE INTO model_tags (model_id, tag) VALUES (?, ?)');
  for (const t of tags) insert.run(modelId, t);
}

export function createModel(db, data) {
  return transaction(db, () => {
    const result = db
      .prepare(
        `INSERT INTO models (user_id, title, description, category, license, file_name, stored_name, file_format, file_size,
          thumbnail_name, visibility, rights_confirmed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        data.userId,
        data.title,
        data.description,
        data.category,
        data.license,
        data.fileName,
        data.storedName,
        data.format,
        data.size,
        data.thumbnailName ?? null,
        data.visibility,
        new Date().toISOString(),
      );
    const id = Number(result.lastInsertRowid);
    setTags(db, id, data.tags);
    return id;
  });
}

export function updateModel(db, id, data) {
  transaction(db, () => {
    db.prepare(
      `UPDATE models SET title = ?, description = ?, category = ?, license = ?, visibility = ?,
         thumbnail_name = COALESCE(?, thumbnail_name), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
    ).run(data.title, data.description, data.category, data.license, data.visibility, data.thumbnailName ?? null, id);
    setTags(db, id, data.tags);
  });
}

/** 論理削除。ファイル本体は呼び出し側で削除する。 */
export function markDeleted(db, id) {
  db.prepare(
    `UPDATE models SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), visibility = 'private', stored_name = NULL,
       thumbnail_name = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
  ).run(id);
}

export function openReportCount(db, modelId) {
  return db.prepare("SELECT COUNT(*) AS n FROM reports WHERE model_id = ? AND status = 'open'").get(modelId).n;
}
