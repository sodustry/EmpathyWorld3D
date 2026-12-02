import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import {
  EMAIL_RE,
  PASSWORD_MIN,
  burnPasswordCheck,
  createSession,
  destroySession,
  destroyUserSessions,
  hashPassword,
  requireLogin,
  safeNext,
  verifyPassword,
} from '../auth.js';
import { audit } from '../audit.js';
import { passwordChangedMail, passwordResetMail, verificationMail } from '../mailer.js';
import { consumeToken, findValidToken, issueToken } from '../tokens.js';
import { startLoginChallenge } from './twofactor.js';

/** 不正利用対策のレート制限（NFR-01）。テストでは DISABLE_RATE_LIMIT=1 で無効化できる。 */
export function makeLimiter({ windowMs, limit, message }) {
  const inner = rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (req, res) => res.status(429).render('error', { title: '操作が多すぎます', message }),
  });
  return (req, res, next) => (req.app.locals.config.rateLimit ? inner(req, res, next) : next());
}

/** 確認メールを送る。送信に失敗しても登録自体は成功させ、false を返す。 */
export async function sendVerificationMail(req, user) {
  const { db, config, mailer } = req.app.locals;
  const token = issueToken(db, user.id, 'verify');
  const url = `${config.baseUrl}/verify-email?token=${encodeURIComponent(token)}`;
  try {
    await mailer.send(verificationMail(config, { to: user.email, name: user.display_name, url }));
    return true;
  } catch (err) {
    if (config.env !== 'test') console.error('確認メールの送信に失敗しました', err);
    return false;
  }
}

async function sendQuietly(req, message) {
  try {
    await req.app.locals.mailer.send(message);
    return true;
  } catch (err) {
    if (req.app.locals.config.env !== 'test') console.error('メールの送信に失敗しました', err);
    return false;
  }
}

export default function authRoutes() {
  const router = Router();

  const loginLimiter = makeLimiter({
    windowMs: 15 * 60_000,
    limit: 10,
    message: 'ログインの試行回数が多すぎます。15分ほど待ってから再度お試しください。',
  });
  // 同じアカウントへの試行は、IP アドレスが違っても 15分に 20 回まで（失敗だけ数える）
  const accountLoginInner = rateLimit({
    windowMs: 15 * 60_000,
    limit: 20,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => `account:${String(req.body?.email ?? '').trim().toLowerCase()}`,
    handler: (req, res) =>
      res.status(429).render('error', {
        title: '操作が多すぎます',
        message: 'このアカウントへのログインの失敗が続いたため、一時的に受け付けを止めています。15分ほど待ってから再度お試しください。パスワードを忘れた場合は再設定してください。',
      }),
  });
  const accountLoginLimiter = (req, res, next) => (req.app.locals.config.rateLimit ? accountLoginInner(req, res, next) : next());
  const signupLimiter = makeLimiter({
    windowMs: 60 * 60_000,
    limit: 10,
    message: 'アカウント作成の試行回数が多すぎます。しばらく待ってから再度お試しください。',
  });
  const mailLimiter = makeLimiter({
    windowMs: 15 * 60_000,
    limit: 5,
    message: 'メールの送信回数が多すぎます。15分ほど待ってから再度お試しください。',
  });

  // ---- 登録・ログイン ----
  router.get('/signup', (req, res) => {
    if (req.user) return res.redirect('/');
    res.render('signup', { title: 'アカウント作成', errors: [], values: {} });
  });

  router.post('/signup', signupLimiter, async (req, res, next) => {
    try {
      const { db, config } = req.app.locals;
      const email = String(req.body.email ?? '').trim();
      const displayName = String(req.body.display_name ?? '').trim();
      const password = String(req.body.password ?? '');
      const errors = [];
      if (!EMAIL_RE.test(email) || email.length > 254) errors.push('メールアドレスの形式が正しくありません。');
      if (displayName.length < 1 || displayName.length > 40) errors.push('表示名は1〜40文字で入力してください。');
      if (password.length < PASSWORD_MIN || password.length > 200) errors.push(`パスワードは${PASSWORD_MIN}文字以上で入力してください。`);
      if (req.body.agree !== 'on') errors.push('利用規約とプライバシーポリシーへの同意が必要です。');
      if (errors.length === 0 && db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
        errors.push('このメールアドレスは既に登録されています。ログインするか、パスワードを忘れた場合は再設定してください。');
      }
      if (errors.length) {
        return res.status(400).render('signup', { title: 'アカウント作成', errors, values: { email, display_name: displayName } });
      }
      const hash = await hashPassword(password);
      const result = db.prepare('INSERT INTO users (email, password_hash, display_name) VALUES (?, ?, ?)').run(email, hash, displayName);
      const userId = Number(result.lastInsertRowid);
      req.user = { id: userId };
      audit(db, req, { action: 'user.signup', targetType: 'user', targetId: userId });
      createSession(db, config, res, userId);
      const sent = await sendVerificationMail(req, { id: userId, email, display_name: displayName });
      res.flash(
        sent ? 'success' : 'error',
        sent
          ? `アカウントを作成しました。${email} に確認メールを送りました。メール内のリンクを開くと、モデルを投稿できるようになります。`
          : 'アカウントを作成しましたが、確認メールを送信できませんでした。画面上部の「確認メールを再送」からもう一度お試しください。',
      );
      res.redirect(safeNext(req.query.next));
    } catch (err) {
      next(err);
    }
  });

  router.get('/login', (req, res) => {
    if (req.user) return res.redirect('/');
    res.render('login', { title: 'ログイン', errors: [], values: {}, next: safeNext(req.query.next) });
  });

  router.post('/login', loginLimiter, accountLoginLimiter, async (req, res, next) => {
    try {
      const { db, config } = req.app.locals;
      const email = String(req.body.email ?? '').trim();
      const password = String(req.body.password ?? '');
      const nextUrl = safeNext(req.body.next);
      const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      const ok = user ? await verifyPassword(password, user.password_hash) : (await burnPasswordCheck(password), false);
      if (!ok) {
        if (user) audit(db, req, { action: 'user.login_failed', targetType: 'user', targetId: user.id });
        return res.status(401).render('login', {
          title: 'ログイン',
          errors: ['メールアドレスまたはパスワードが正しくありません。'],
          values: { email },
          next: nextUrl,
        });
      }
      if (user.status === 'suspended') {
        return res.status(403).render('login', {
          title: 'ログイン',
          errors: [`このアカウントは運営により利用停止されています。${user.status_reason ? `理由: ${user.status_reason}。` : ''}心当たりがない場合はお問い合わせください。`],
          values: { email },
          next: nextUrl,
        });
      }
      if (user.totp_enabled_at) {
        // 2段階認証を設定している人は、認証アプリのコードを確かめてからログインさせる
        startLoginChallenge(db, config, res, user.id, nextUrl);
        return res.redirect('/login/2fa');
      }
      destroySession(db, config, req, res);
      createSession(db, config, res, user.id);
      res.flash('success', `${user.display_name} さん、おかえりなさい。`);
      res.redirect(nextUrl);
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', (req, res) => {
    const { db, config } = req.app.locals;
    destroySession(db, config, req, res);
    res.flash('info', 'ログアウトしました。');
    res.redirect('/');
  });

  // ---- メールアドレスの確認 ----
  router.get('/verify-email', (req, res) => {
    const { db } = req.app.locals;
    const userId = consumeToken(db, req.query.token, 'verify');
    if (!userId) {
      return res.status(400).render('error', {
        title: '確認リンクが無効です',
        message:
          'リンクの有効期限（24時間）が切れているか、既に使われています。ログインして、画面上部の「確認メールを再送」から新しいリンクを受け取ってください。',
      });
    }
    db.prepare(
      `UPDATE users SET email_verified_at = COALESCE(email_verified_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) WHERE id = ?`,
    ).run(userId);
    audit(db, req, { action: 'user.email_verified', targetType: 'user', targetId: userId });
    res.flash('success', 'メールアドレスの確認が完了しました。モデルを投稿できます。');
    res.redirect(req.user ? '/upload' : '/login');
  });

  router.post('/verify-email/resend', requireLogin, mailLimiter, async (req, res, next) => {
    try {
      if (req.user.email_verified_at) {
        res.flash('info', 'メールアドレスは確認済みです。');
        return res.redirect('/');
      }
      const sent = await sendVerificationMail(req, req.user);
      res.flash(
        sent ? 'success' : 'error',
        sent
          ? `${req.user.email} に確認メールを再送しました。届かない場合は迷惑メールフォルダもご確認ください。`
          : '確認メールを送信できませんでした。時間をおいて再度お試しください。',
      );
      res.redirect(safeNext(req.body.back));
    } catch (err) {
      next(err);
    }
  });

  // ---- パスワード再設定 ----
  router.get('/forgot-password', (req, res) => {
    res.render('forgot-password', { title: 'パスワードの再設定', errors: [], values: {}, sent: false });
  });

  router.post('/forgot-password', mailLimiter, async (req, res, next) => {
    try {
      const { db, config } = req.app.locals;
      const email = String(req.body.email ?? '').trim();
      if (!EMAIL_RE.test(email)) {
        return res.status(400).render('forgot-password', {
          title: 'パスワードの再設定',
          errors: ['メールアドレスの形式が正しくありません。'],
          values: { email },
          sent: false,
        });
      }
      const user = db.prepare("SELECT * FROM users WHERE email = ? AND status != 'suspended'").get(email);
      if (user) {
        const token = issueToken(db, user.id, 'reset');
        const url = `${config.baseUrl}/reset-password?token=${encodeURIComponent(token)}`;
        // 応答時間から登録の有無が分からないよう、送信の完了を待たない
        void sendQuietly(req, passwordResetMail(config, { to: user.email, name: user.display_name, url }));
        audit(db, req, { action: 'user.password_reset_requested', targetType: 'user', targetId: user.id });
      }
      // 登録の有無が分からないよう、結果は常に同じ表示にする
      res.render('forgot-password', { title: 'パスワードの再設定', errors: [], values: { email }, sent: true });
    } catch (err) {
      next(err);
    }
  });

  const invalidResetLink = (res) =>
    res.status(400).render('error', {
      title: '再設定リンクが無効です',
      message: 'リンクの有効期限（1時間）が切れているか、既に使われています。もう一度「パスワードを忘れた方」から手続きしてください。',
    });

  router.get('/reset-password', (req, res) => {
    const token = String(req.query.token ?? '');
    if (!findValidToken(req.app.locals.db, token, 'reset')) return invalidResetLink(res);
    res.render('reset-password', { title: '新しいパスワードの設定', errors: [], token });
  });

  router.post('/reset-password', mailLimiter, async (req, res, next) => {
    try {
      const { db, config } = req.app.locals;
      const token = String(req.body.token ?? '');
      const password = String(req.body.password ?? '');
      const confirm = String(req.body.password_confirm ?? '');
      if (!findValidToken(db, token, 'reset')) return invalidResetLink(res);
      const errors = [];
      if (password.length < PASSWORD_MIN || password.length > 200) errors.push(`パスワードは${PASSWORD_MIN}文字以上で入力してください。`);
      if (password !== confirm) errors.push('確認用のパスワードが一致しません。');
      if (errors.length) return res.status(400).render('reset-password', { title: '新しいパスワードの設定', errors, token });

      const hash = await hashPassword(password);
      const userId = consumeToken(db, token, 'reset');
      if (!userId) return invalidResetLink(res);
      // 再設定リンクを受け取れた = メールアドレスの持ち主なので、確認済みにする
      db.prepare(
        `UPDATE users SET password_hash = ?, email_verified_at = COALESCE(email_verified_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
      ).run(hash, userId);
      db.prepare("DELETE FROM email_tokens WHERE user_id = ? AND purpose = 'reset' AND used_at IS NULL").run(userId);
      destroyUserSessions(db, userId); // 他の端末のログインも無効にする
      destroySession(db, config, req, res);
      audit(db, req, { action: 'user.password_reset', targetType: 'user', targetId: userId });
      const user = db.prepare('SELECT email, display_name FROM users WHERE id = ?').get(userId);
      await sendQuietly(req, passwordChangedMail(config, { to: user.email, name: user.display_name }));
      res.flash('success', 'パスワードを再設定しました。新しいパスワードでログインしてください。');
      res.redirect('/login');
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export { sendQuietly };
