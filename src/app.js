import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import { cleanupExpiredSessions, csrfProtection, sessionMiddleware } from './auth.js';
import { CATEGORIES, FORMATS, LICENSES, REPORT_REASONS, getCategory, getFormat, getLicense } from './catalog.js';
import { getSetting, openDatabase } from './db.js';
import { formatBytes } from './files.js';
import { createMailer } from './mailer.js';
import { Monitor } from './monitor.js';
import { retentionDeadline, startRetentionJob } from './retention.js';
import { makeLimiter } from './routes/auth.js';
import { ThumbnailQueue } from './thumbnails.js';
import { cleanupExpiredTokens } from './tokens.js';
import adminRoutes from './routes/admin.js';
import authRoutes from './routes/auth.js';
import twoFactorRoutes from './routes/twofactor.js';
import modelRoutes from './routes/models.js';
import pageRoutes from './routes/pages.js';
import userRoutes from './routes/users.js';

function formatDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  // 対象地域は未決（§11）のため、表示は日本時間に固定している。
  const jst = new Date(d.getTime() + 9 * 3600_000);
  return `${jst.getUTCFullYear()}/${pad(jst.getUTCMonth() + 1)}/${pad(jst.getUTCDate())} ${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())}`;
}

export function createApp(config) {
  for (const dir of [config.dataDir, config.uploadDir, config.tmpDir, path.join(config.uploadDir, 'models'), path.join(config.uploadDir, 'thumbs')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = openDatabase(config.dbPath, config.dbKey);
  cleanupExpiredSessions(db);
  cleanupExpiredTokens(db);

  const app = express();
  app.locals.config = config;
  app.locals.db = db;
  app.locals.mailer = createMailer(config);
  const monitor = new Monitor({ db, config, mailer: app.locals.mailer });
  app.locals.monitor = monitor;
  monitor.start();
  app.locals.retentionTimer = startRetentionJob(app);
  app.locals.thumbnails = new ThumbnailQueue({ db, config, log: config.env === 'test' ? () => {} : console.log });
  if (config.autoThumbnails) {
    // 起動時に、サムネイルのない既存モデルの分も作る（裏で 1 件ずつ）
    const pending = app.locals.thumbnails.backfill();
    if (pending && config.env !== 'test') console.log(`サムネイルのないモデル ${pending} 件の自動作成を始めます。`);
  }
  app.set('view engine', 'ejs');
  app.set('views', path.join(config.root, 'views'));
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', /^\d+$/.test(config.trustProxy) ? Number(config.trustProxy) : config.trustProxy);

  // 死活監視はコンテナ内から HTTP で叩くため、HTTPS リダイレクトより前に置く
  // 外部の監視サービス（UptimeRobot など）やコンテナの死活監視が叩く。DB と空き容量も確かめる
  app.get('/healthz', (req, res) => {
    let dbOk = false;
    try {
      dbOk = db.prepare('SELECT 1 AS ok').get().ok === 1;
    } catch {
      dbOk = false;
    }
    const disk = monitor.disk();
    const diskOk = !disk || disk.freePercent >= 1;
    const ok = dbOk && diskOk;
    res.set('Cache-Control', 'no-store');
    res.status(ok ? 200 : 503).json({ ok, db: dbOk, disk: diskOk });
  });
  app.use(monitor.middleware());

  // 本番では HTTP のリクエストを HTTPS（BASE_URL）へ転送する。
  // req.secure はリバースプロキシの X-Forwarded-Proto を信頼して判定する（TRUST_PROXY）。
  app.use((req, res, next) => {
    if (!config.requireHttps || req.secure) return next();
    res.redirect(308, `${config.baseUrl}${req.originalUrl}`);
  });

  app.use((req, res, next) => {
    res.locals.nonce = crypto.randomBytes(16).toString('base64');
    next();
  });
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", (req, res) => `'nonce-${res.locals.nonce}'`],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'blob:'],
          connectSrc: ["'self'", 'data:', 'blob:'],
          workerSrc: ["'self'", 'blob:'],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          upgradeInsecureRequests: config.secureCookies ? [] : null,
        },
      },
      strictTransportSecurity: config.secureCookies,
      crossOriginEmbedderPolicy: false,
    }),
  );

  app.use('/static', express.static(path.join(config.root, 'public'), { maxAge: config.env === 'production' ? '1d' : 0 }));
  app.use(
    '/vendor/three',
    express.static(path.join(config.root, 'node_modules', 'three'), { maxAge: config.env === 'production' ? '7d' : 0 }),
  );

  app.use(cookieParser());
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));
  app.use(sessionMiddleware(db, config));

  app.use((req, res, next) => {
    res.locals.siteName = config.siteName;
    res.locals.path = req.path;
    res.locals.query = req.query;
    res.locals.maintenance = config.maintenance;
    res.locals.demoMode = config.demoMode;
    res.locals.demoEndDate = config.demoEndDate;
    res.locals.siteNotice = getSetting(db, 'site_notice', '');
    res.locals.CATEGORIES = CATEGORIES;
    res.locals.LICENSES = LICENSES;
    res.locals.FORMATS = FORMATS;
    res.locals.REPORT_REASONS = REPORT_REASONS;
    res.locals.getCategory = getCategory;
    res.locals.getLicense = getLicense;
    res.locals.getFormat = getFormat;
    res.locals.formatBytes = formatBytes;
    res.locals.formatDate = formatDate;
    res.locals.limits = {
      maxModelBytes: config.maxModelBytes,
      maxThumbnailBytes: config.maxThumbnailBytes,
      userQuotaBytes: config.userQuotaBytes,
    };
    res.locals.contactEmail = config.contactEmail;
    res.locals.retentionDays = config.retentionDays;
    res.locals.retentionDeadline = req.user?.renewed_at ? retentionDeadline(req.user.renewed_at, config).toISOString() : null;
    res.locals.title = '';
    res.locals.flash = null;
    if (req.cookies?.ew3d_flash) {
      try {
        res.locals.flash = JSON.parse(req.cookies.ew3d_flash);
      } catch {
        // 壊れた Cookie は無視
      }
      res.clearCookie('ew3d_flash', { path: '/' });
    }
    res.flash = (type, message) =>
      res.cookie('ew3d_flash', JSON.stringify({ type, message }), {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.secureCookies,
        path: '/',
        maxAge: 60_000,
      });
    next();
  });

  // メンテナンス中は閲覧のみ許可する（NFR-03）。
  app.use((req, res, next) => {
    if (!config.maintenance || ['GET', 'HEAD'].includes(req.method)) return next();
    if (req.path === '/login' || req.path === '/logout') return next();
    if (req.user?.role === 'admin') return next();
    res.status(503).render('error', {
      title: 'メンテナンス中です',
      message: '現在メンテナンス中のため、投稿・編集などの操作は一時的に停止しています。閲覧とダウンロードはご利用いただけます。終了までしばらくお待ちください。',
    });
  });

  // ブラウザーで起きたエラー（3D プレビューの失敗など）の報告を受け取る。ログイン不要・記録のみ
  const clientErrorLimiter = makeLimiter({ windowMs: 10 * 60_000, limit: 20, message: 'too many reports' });
  app.post('/errors/client', clientErrorLimiter, express.json({ limit: '16kb' }), (req, res) => {
    const b = req.body ?? {};
    const message = String(b.message ?? '').slice(0, 500);
    if (message) {
      const err = new Error(message);
      err.stack = `${message}\n${String(b.stack ?? '').slice(0, 3000)}`;
      monitor.recordError(err, { source: 'client', path: String(b.page ?? '').slice(0, 300) });
    }
    res.status(204).end();
  });
  // 壊れた・大きすぎる報告はサーバーのエラーとして扱わず、静かに断る
  // eslint-disable-next-line no-unused-vars
  app.use('/errors/client', (err, req, res, next) => res.status(err.status ?? 400).end());

  app.use(csrfProtection);

  app.use(pageRoutes());
  app.use(authRoutes());
  app.use(twoFactorRoutes());
  app.use(modelRoutes());
  app.use(userRoutes());
  app.use('/admin', adminRoutes());

  if (config.env === 'test') {
    // テストでサーバーエラーを起こすための入口（本番では作らない）
    app.get('/__test/error', () => {
      throw new Error('テスト用のエラー');
    });
  }

  app.use((req, res) => {
    res.status(404).render('error', {
      title: 'ページが見つかりません',
      message: 'URL が間違っているか、ページが削除・非公開になった可能性があります。トップページから探し直してください。',
    });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (config.env !== 'test') console.error(err);
    monitor.recordError(err, { source: 'server', path: `${req.method} ${req.path}` });
    if (res.headersSent) return;
    res.status(500).render('error', {
      title: 'エラーが発生しました',
      message: '一時的な問題が発生しました。時間をおいて再度お試しください。解決しない場合はお問い合わせください。',
    });
  });

  return app;
}
