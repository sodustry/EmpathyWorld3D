// 2段階認証を解除する（最後の手段）。運営者が認証アプリも予備コードも使えなくなり、
// ほかに解除できる運営者もいない場合に、サーバー上で実行する。
//   npm run reset-2fa -- <メールアドレス>
// Docker: docker compose exec -u node app node scripts/reset-2fa.js <メールアドレス>
// 実行前に、本人であることを必ず確かめること。実行内容は監査ログに残る。
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { disableTwoFactor } from '../src/routes/twofactor.js';
import { destroyUserSessions } from '../src/auth.js';

const email = process.argv[2];
if (!email) {
  console.error('使い方: npm run reset-2fa -- <メールアドレス>');
  process.exit(1);
}
const config = loadConfig();
const db = openDatabase(config.dbPath, config.dbKey);
const user = db.prepare('SELECT id, totp_enabled_at FROM users WHERE email = ?').get(email);
if (!user) {
  console.error(`ユーザーが見つかりません: ${email}`);
  process.exitCode = 1;
} else if (!user.totp_enabled_at) {
  console.log('このユーザーは2段階認証を設定していません。');
} else {
  disableTwoFactor(db, user.id);
  destroyUserSessions(db, user.id);
  db.prepare("INSERT INTO audit_logs (actor_id, action, target_type, target_id, detail, ip) VALUES (NULL, 'admin.2fa_reset', 'user', ?, ?, 'cli')").run(
    user.id,
    JSON.stringify({ reason: 'サーバー上のコマンドで解除' }),
  );
  console.log(`${email} の2段階認証を解除しました。次回ログイン後に設定し直してください。`);
}
db.close();
