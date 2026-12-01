// 運営者アカウントを作成する、または既存ユーザーを運営者にする。
//   npm run create-admin -- <メールアドレス> [表示名]
// パスワードは環境変数 ADMIN_PASSWORD か、対話入力で指定する（新規作成時のみ）。
import readline from 'node:readline/promises';
import { hashPassword, EMAIL_RE, PASSWORD_MIN } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';

const [email, displayName = '運営'] = process.argv.slice(2);
if (!email || !EMAIL_RE.test(email)) {
  console.error('使い方: npm run create-admin -- <メールアドレス> [表示名]');
  process.exit(1);
}

const config = loadConfig();
const db = openDatabase(config.dbPath, config.dbKey);
const existing = db.prepare('SELECT id, role FROM users WHERE email = ?').get(email);

if (existing) {
  db.prepare("UPDATE users SET role = 'admin', status = 'active', status_reason = '', email_verified_at = COALESCE(email_verified_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) WHERE id = ?").run(existing.id);
  console.log(`既存ユーザー #${existing.id} (${email}) を運営者にしました。`);
} else {
  let password = process.env.ADMIN_PASSWORD;
  if (!password) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    password = await rl.question(`パスワード（${PASSWORD_MIN}文字以上）: `);
    rl.close();
  }
  if (!password || password.length < PASSWORD_MIN) {
    console.error(`パスワードは${PASSWORD_MIN}文字以上にしてください。`);
    process.exit(1);
  }
  const result = db
    .prepare("INSERT INTO users (email, password_hash, display_name, role, email_verified_at) VALUES (?, ?, ?, 'admin', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))")
    .run(email, await hashPassword(password), displayName);
  console.log(`運営者アカウント #${result.lastInsertRowid} (${email}) を作成しました。`);
}
db.close();
