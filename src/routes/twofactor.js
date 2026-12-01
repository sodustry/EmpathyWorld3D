// 2段階認証（認証アプリのワンタイムパスワード）。運営者は必須、一般の会員は任意。
import crypto from 'node:crypto';
import { Router } from 'express';
import QRCode from 'qrcode';
import { audit } from '../audit.js';
import { cookieOptions, createSession, destroySession, requireLogin, safeNext, verifyPassword } from '../auth.js';
import { transaction } from '../db.js';
import { twoFactorChangedMail } from '../mailer.js';
import { generateRecoveryCodes, generateSecret, hashRecoveryCode, otpauthUrl, verifyTotp } from '../totp.js';
import { makeLimiter, sendQuietly } from './auth.js';

export const CHALLENGE_COOKIE = 'ew3d_mfa';
const CHALLENGE_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');

/** パスワードが合った後、コード入力待ちの状態を作る（まだログインはさせない）。 */
export function startLoginChallenge(db, config, res, userId, nextUrl) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('DELETE FROM login_challenges WHERE user_id = ? OR expires_at < ?').run(userId, new Date().toISOString());
  db.prepare('INSERT INTO login_challenges (token_hash, user_id, next_url, expires_at) VALUES (?, ?, ?, ?)').run(
    sha256(token),
    userId,
    nextUrl,
    new Date(Date.now() + CHALLENGE_MINUTES * 60_000).toISOString(),
  );
  res.cookie(CHALLENGE_COOKIE, token, cookieOptions(config, CHALLENGE_MINUTES * 60_000));
}

function storeRecoveryCodes(db, userId) {
  const codes = generateRecoveryCodes();
  transaction(db, () => {
    db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
    const insert = db.prepare('INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)');
    for (const c of codes) insert.run(userId, hashRecoveryCode(c));
  });
  return codes;
}

/** 認証アプリのコードか予備コードを確かめる。成功なら { method } を返す。 */
function checkSecondFactor(db, userId, input) {
  const user = db.prepare('SELECT totp_secret, totp_last_step FROM users WHERE id = ?').get(userId);
  const code = String(input ?? '').trim();
  if (/^\d[\d\s]{5,}$/.test(code)) {
    const step = verifyTotp(user?.totp_secret, code, { lastStep: user?.totp_last_step ?? 0 });
    if (step === null) return null;
    db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, userId);
    return { method: 'totp' };
  }
  const row = db.prepare('SELECT id FROM recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL').get(userId, hashRecoveryCode(code));
  if (!row) return null;
  const used = db
    .prepare("UPDATE recovery_codes SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND used_at IS NULL")
    .run(row.id);
  return used.changes === 1 ? { method: 'recovery' } : null;
}

function remainingRecoveryCodes(db, userId) {
  return db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL').get(userId).n;
}

export default function twoFactorRoutes() {
  const router = Router();
  const codeLimiter = makeLimiter({
    windowMs: 15 * 60_000,
    limit: 15,
    message: 'コードの入力回数が多すぎます。15分ほど待ってから再度お試しください。',
  });

  // ---- 設定画面 ----
  const renderSettings = async (req, res, status = 200, errors = []) => {
    const { db, config } = req.app.locals;
    const user = db.prepare('SELECT email, totp_enabled_at, totp_pending_secret FROM users WHERE id = ?').get(req.user.id);
    let setup = null;
    if (!user.totp_enabled_at) {
      let secret = user.totp_pending_secret;
      if (!secret) {
        secret = generateSecret();
        db.prepare('UPDATE users SET totp_pending_secret = ? WHERE id = ?').run(secret, req.user.id);
      }
      const url = otpauthUrl({ secret, account: user.email, issuer: config.siteName });
      setup = { secret: secret.replace(/(.{4})/g, '$1 ').trim(), qrSvg: await QRCode.toString(url, { type: 'svg', margin: 1, width: 220 }) };
    }
    res.status(status).render('2fa', {
      title: '2段階認証',
      errors,
      enabled: Boolean(user.totp_enabled_at),
      enabledAt: user.totp_enabled_at,
      remaining: remainingRecoveryCodes(db, req.user.id),
      required: req.user.role === 'admin' && config.requireAdmin2fa,
      setup,
    });
  };

  router.get('/settings/2fa', requireLogin, (req, res, next) => renderSettings(req, res).catch(next));

  router.post('/settings/2fa/enable', requireLogin, codeLimiter, async (req, res, next) => {
    try {
      const { db, config } = req.app.locals;
      const row = db.prepare('SELECT password_hash, totp_pending_secret, totp_enabled_at FROM users WHERE id = ?').get(req.user.id);
      if (row.totp_enabled_at) return res.redirect('/settings/2fa');
      if (!(await verifyPassword(String(req.body.password ?? ''), row.password_hash))) {
        return renderSettings(req, res, 400, ['パスワードが正しくありません。']);
      }
      const step = verifyTotp(row.totp_pending_secret, req.body.code);
      if (step === null) {
        return renderSettings(req, res, 400, ['確認コードが正しくありません。認証アプリに表示されている6桁の数字を入力してください（時刻がずれていないかも確認してください）。']);
      }
      db.prepare(
        `UPDATE users SET totp_secret = totp_pending_secret, totp_pending_secret = NULL, totp_last_step = ?,
           totp_enabled_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
      ).run(step, req.user.id);
      const codes = storeRecoveryCodes(db, req.user.id);
      audit(db, req, { action: 'user.2fa_enable', targetType: 'user', targetId: req.user.id });
      await sendQuietly(req, twoFactorChangedMail(config, { to: req.user.email, name: req.user.display_name, enabled: true }));
      res.render('2fa-codes', { title: '予備コード', codes, first: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/settings/2fa/disable', requireLogin, codeLimiter, async (req, res, next) => {
    try {
      const { db, config } = req.app.locals;
      const row = db.prepare('SELECT password_hash, totp_enabled_at FROM users WHERE id = ?').get(req.user.id);
      if (!row.totp_enabled_at) return res.redirect('/settings/2fa');
      if (!(await verifyPassword(String(req.body.password ?? ''), row.password_hash))) {
        return renderSettings(req, res, 400, ['パスワードが正しくありません。']);
      }
      if (!checkSecondFactor(db, req.user.id, req.body.code)) {
        return renderSettings(req, res, 400, ['確認コードが正しくありません。']);
      }
      disableTwoFactor(db, req.user.id);
      audit(db, req, { action: 'user.2fa_disable', targetType: 'user', targetId: req.user.id });
      await sendQuietly(req, twoFactorChangedMail(config, { to: req.user.email, name: req.user.display_name, enabled: false }));
      res.flash('info', '2段階認証を解除しました。');
      res.redirect('/settings/2fa');
    } catch (err) {
      next(err);
    }
  });

  router.post('/settings/2fa/recovery-codes', requireLogin, codeLimiter, async (req, res, next) => {
    try {
      const { db } = req.app.locals;
      const row = db.prepare('SELECT password_hash, totp_enabled_at FROM users WHERE id = ?').get(req.user.id);
      if (!row.totp_enabled_at) return res.redirect('/settings/2fa');
      if (!(await verifyPassword(String(req.body.password ?? ''), row.password_hash))) {
        return renderSettings(req, res, 400, ['パスワードが正しくありません。']);
      }
      if (!checkSecondFactor(db, req.user.id, req.body.code)) return renderSettings(req, res, 400, ['確認コードが正しくありません。']);
      const codes = storeRecoveryCodes(db, req.user.id);
      audit(db, req, { action: 'user.2fa_recovery_regenerate', targetType: 'user', targetId: req.user.id });
      res.render('2fa-codes', { title: '予備コード', codes, first: false });
    } catch (err) {
      next(err);
    }
  });

  // ---- ログイン時のコード入力 ----
  const findChallenge = (req) => {
    const token = req.cookies?.[CHALLENGE_COOKIE];
    if (!token) return null;
    const row = req.app.locals.db.prepare('SELECT * FROM login_challenges WHERE token_hash = ?').get(sha256(token));
    if (!row || row.expires_at < new Date().toISOString()) return null;
    return row;
  };

  router.get('/login/2fa', (req, res) => {
    if (!findChallenge(req)) {
      res.flash('error', 'もう一度ログインしてください（コード入力の有効期限は10分です）。');
      return res.redirect('/login');
    }
    res.render('login-2fa', { title: '2段階認証', errors: [] });
  });

  router.post('/login/2fa', codeLimiter, async (req, res, next) => {
    try {
      const { db, config } = req.app.locals;
      const challenge = findChallenge(req);
      if (!challenge) {
        res.flash('error', 'もう一度ログインしてください（コード入力の有効期限は10分です）。');
        return res.redirect('/login');
      }
      const user = db.prepare('SELECT id, display_name, status, totp_enabled_at FROM users WHERE id = ?').get(challenge.user_id);
      const clear = () => {
        db.prepare('DELETE FROM login_challenges WHERE token_hash = ?').run(challenge.token_hash);
        res.clearCookie(CHALLENGE_COOKIE, cookieOptions(config));
      };
      if (!user || user.status === 'suspended' || !user.totp_enabled_at) {
        clear();
        return res.redirect('/login');
      }
      const result = checkSecondFactor(db, user.id, req.body.code);
      if (!result) {
        const attempts = challenge.attempts + 1;
        req.user = { id: user.id };
        audit(db, req, { action: 'user.2fa_failed', targetType: 'user', targetId: user.id });
        req.user = null;
        if (attempts >= MAX_ATTEMPTS) {
          clear();
          res.flash('error', 'コードを続けて間違えたため、ログインをやり直してください。');
          return res.redirect('/login');
        }
        db.prepare('UPDATE login_challenges SET attempts = ? WHERE token_hash = ?').run(attempts, challenge.token_hash);
        return res.status(401).render('login-2fa', {
          title: '2段階認証',
          errors: [`コードが正しくありません（あと ${MAX_ATTEMPTS - attempts} 回）。`],
        });
      }
      clear();
      destroySession(db, config, req, res);
      createSession(db, config, res, user.id);
      req.user = { id: user.id };
      if (result.method === 'recovery') {
        const left = remainingRecoveryCodes(db, user.id);
        audit(db, req, { action: 'user.2fa_recovery_used', targetType: 'user', targetId: user.id, detail: { remaining: left } });
        res.flash('info', `予備コードでログインしました。残りの予備コードは ${left} 個です。${left <= 3 ? '「2段階認証」の設定から作り直してください。' : ''}`);
      } else {
        res.flash('success', `${user.display_name} さん、おかえりなさい。`);
      }
      res.redirect(safeNext(challenge.next_url));
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export function disableTwoFactor(db, userId) {
  transaction(db, () => {
    db.prepare(
      'UPDATE users SET totp_secret = NULL, totp_pending_secret = NULL, totp_enabled_at = NULL, totp_last_step = 0 WHERE id = ?',
    ).run(userId);
    db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
  });
}
