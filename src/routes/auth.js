import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import {
  EMAIL_RE,
  PASSWORD_MIN,
  burnPasswordCheck,
  createSession,
  destroySession,
  hashPassword,
  safeNext,
  verifyPassword,
} from '../auth.js';
import { audit } from '../audit.js';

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

export default function authRoutes() {
  const router = Router();

  const loginLimiter = makeLimiter({
    windowMs: 15 * 60_000,
    limit: 10,
    message: 'ログインの試行回数が多すぎます。15分ほど待ってから再度お試しください。',
  });
  const signupLimiter = makeLimiter({
    windowMs: 60 * 60_000,
    limit: 10,
    message: 'アカウント作成の試行回数が多すぎます。しばらく待ってから再度お試しください。',
  });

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
        errors.push('このメールアドレスは既に登録されています。ログインしてください。');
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
      res.flash('success', 'アカウントを作成しました。さっそくモデルを投稿してみましょう。');
      res.redirect(safeNext(req.query.next));
    } catch (err) {
      next(err);
    }
  });

  router.get('/login', (req, res) => {
    if (req.user) return res.redirect('/');
    res.render('login', { title: 'ログイン', errors: [], values: {}, next: safeNext(req.query.next) });
  });

  router.post('/login', loginLimiter, async (req, res, next) => {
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

  return router;
}
