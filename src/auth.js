import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);

const SESSION_COOKIE = 'ew3d_sid';
const CSRF_COOKIE = 'ew3d_csrf';
const SESSION_DAYS = 30;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/** パスワードは scrypt + ソルトで保存する（NFR-01）。 */
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64, SCRYPT_PARAMS);
  return `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, keyB64] = parts;
  const expected = Buffer.from(keyB64, 'base64');
  const key = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(N),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT_PARAMS.maxmem,
  });
  return crypto.timingSafeEqual(key, expected);
}

// ユーザーが存在しない場合も同じ時間をかけて、メールアドレスの有無を推測されにくくする。
let dummyHash;
export async function burnPasswordCheck(password) {
  dummyHash ??= await hashPassword('dummy-password-for-timing');
  await verifyPassword(password, dummyHash);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function randomToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function cookieOptions(config, maxAgeMs) {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.secureCookies,
    path: '/',
    ...(maxAgeMs ? { maxAge: maxAgeMs } : {}),
  };
}

export function createSession(db, config, res, userId) {
  const token = randomToken();
  const csrf = randomToken();
  const expires = new Date(Date.now() + SESSION_DAYS * 86400_000).toISOString();
  db.prepare('INSERT INTO sessions (token_hash, user_id, csrf_token, expires_at) VALUES (?, ?, ?, ?)').run(
    sha256(token),
    userId,
    csrf,
    expires,
  );
  res.cookie(SESSION_COOKIE, token, cookieOptions(config, SESSION_DAYS * 86400_000));
  renewAccount(db, userId);
}

/** ログイン・利用があったことを記録し、保存期限を延ばす。 */
export function renewAccount(db, userId) {
  db.prepare("UPDATE users SET renewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), retention_warned_at = NULL WHERE id = ?").run(userId);
}

export function destroySession(db, config, req, res) {
  const token = req.cookies?.[SESSION_COOKIE];
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  res.clearCookie(SESSION_COOKIE, cookieOptions(config));
}

export function destroyUserSessions(db, userId) {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

/**
 * Cookie からログイン中のユーザーを読み込み、CSRF トークンを用意する。
 * 未ログイン時は Cookie によるダブルサブミット方式、ログイン時はセッションに紐づくトークンを使う。
 */
export function sessionMiddleware(db, config) {
  const findSession = db.prepare(`
    SELECT s.csrf_token, s.expires_at, u.*
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?`);
  const deleteSession = db.prepare('DELETE FROM sessions WHERE token_hash = ?');
  const unread = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE user_id = ? AND read_at IS NULL');

  return (req, res, next) => {
    req.user = null;
    const token = req.cookies?.[SESSION_COOKIE];
    if (token) {
      const hash = sha256(token);
      const row = findSession.get(hash);
      if (!row || row.expires_at < new Date().toISOString() || row.status === 'suspended') {
        if (row) deleteSession.run(hash);
        res.clearCookie(SESSION_COOKIE, cookieOptions(config));
      } else {
        const { csrf_token: csrfToken, expires_at: _expires, password_hash: _ph, totp_secret: _ts, totp_pending_secret: _tp, ...user } = row;
        req.user = user;
        req.csrfToken = csrfToken;
        // ログインしたまま使っている人も更新扱いにする（書き込みは 1 日 1 回まで）
        if (!user.renewed_at || Date.now() - Date.parse(user.renewed_at) > 86400_000) {
          renewAccount(db, user.id);
          user.renewed_at = new Date().toISOString();
        }
      }
    }

    if (!req.csrfToken) {
      let csrf = req.cookies?.[CSRF_COOKIE];
      if (!csrf || csrf.length < 32) {
        csrf = randomToken();
        res.cookie(CSRF_COOKIE, csrf, cookieOptions(config));
      }
      req.csrfToken = csrf;
    }

    res.locals.currentUser = req.user;
    res.locals.csrfToken = req.csrfToken;
    res.locals.unreadMessages = req.user ? unread.get(req.user.id).n : 0;
    next();
  };
}

/** 状態を変更するリクエストの CSRF トークンを検証する。multipart の場合は multer の後に呼ぶ。 */
export function verifyCsrf(req) {
  const sent = req.get('x-csrf-token') || req.body?._csrf || '';
  const expected = req.csrfToken || '';
  if (!sent || sent.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(sent), Buffer.from(expected));
}

export function csrfProtection(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.is('multipart/form-data')) return next(); // ルート側で multer 後に検証する
  if (!verifyCsrf(req)) {
    return res.status(403).render('error', {
      title: '操作を確認できませんでした',
      message: 'ページの有効期限が切れたか、不正なリクエストの可能性があります。ページを再読み込みしてから、もう一度お試しください。',
    });
  }
  next();
}

export function requireLogin(req, res, next) {
  if (req.user) return next();
  const back = encodeURIComponent(req.originalUrl);
  return res.redirect(`/login?next=${back}`);
}

/** 投稿・編集を行える状態か（運営による投稿制限を受けていないか）。 */
export function requireCanPost(req, res, next) {
  if (!req.user) return requireLogin(req, res, next);
  if (!req.user.email_verified_at) {
    return res.status(403).render('verify-required', { title: 'メールアドレスの確認が必要です' });
  }
  if (req.user.status === 'restricted') {
    return res.status(403).render('error', {
      title: '投稿機能が制限されています',
      message: `運営により、このアカウントの投稿・編集が制限されています。${
        req.user.status_reason ? `理由: ${req.user.status_reason}。` : ''
      }詳しくはお知らせをご確認いただくか、お問い合わせください。`,
    });
  }
  next();
}

export function requireAdmin(req, res, next) {
  if (req.user?.role === 'admin') {
    // 運営者は 2段階認証の設定が必須（運営画面を乗っ取られにくくする）
    if (req.app.locals.config.requireAdmin2fa && !req.user.totp_enabled_at) {
      res.flash('error', '運営メニューを使うには、2段階認証の設定が必要です。認証アプリで設定してください。');
      return res.redirect('/settings/2fa');
    }
    return next();
  }
  if (!req.user) return requireLogin(req, res, next);
  return res.status(403).render('error', { title: 'アクセスできません', message: 'このページは運営者のみ利用できます。' });
}

export function cleanupExpiredSessions(db) {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(new Date().toISOString());
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const PASSWORD_MIN = 8;

/** ログイン後のリダイレクト先を同一サイト内のパスに限定する。 */
export function safeNext(next, fallback = '/') {
  // "/\evil" や "/<タブ>/evil" はブラウザーが "//evil"（別のサイト）と解釈するため、バックスラッシュと制御文字も拒否する
  if (typeof next !== 'string' || !next.startsWith('/') || next.startsWith('//') || /[\\\x00-\x1f\x7f]/.test(next)) {
    return fallback;
  }
  return next;
}
