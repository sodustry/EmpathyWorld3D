// 開発用のデモデータを作成する（本番では使わないこと）。
//   npm run seed:dev
// 作成されるアカウント（開発専用）:
//   運営者: admin@example.com / dev-password-123
//   一般:   demo@example.com  / dev-password-123
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hashPassword } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createModel } from '../src/models.js';

const DEV_PASSWORD = 'dev-password-123';
const config = loadConfig();
if (config.env === 'production') {
  console.error('本番環境では実行できません。');
  process.exit(1);
}
fs.mkdirSync(path.join(config.uploadDir, 'models'), { recursive: true });
const db = openDatabase(config.dbPath, config.dbKey);

async function ensureUser(email, displayName, role) {
  const found = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (found) return found.id;
  const r = db
    .prepare("INSERT INTO users (email, password_hash, display_name, role, bio, email_verified_at) VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))")
    .run(email, await hashPassword(DEV_PASSWORD), displayName, role, role === 'admin' ? '' : 'ローポリの小物を作っています。');
  return Number(r.lastInsertRowid);
}

function boxObj() {
  const v = [
    [-1, 0, -1], [1, 0, -1], [1, 2, -1], [-1, 2, -1],
    [-1, 0, 1], [1, 0, 1], [1, 2, 1], [-1, 2, 1],
  ];
  const f = [[1, 2, 3, 4], [5, 8, 7, 6], [1, 5, 6, 2], [2, 6, 7, 3], [3, 7, 8, 4], [5, 1, 4, 8]];
  return `# box\no Box\n${v.map((p) => `v ${p.join(' ')}`).join('\n')}\n${f.map((x) => `f ${x.join(' ')}`).join('\n')}\n`;
}

function stlFromTriangles(tris) {
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.write('EmpathyWorld3D sample', 0, 'latin1');
  buf.writeUInt32LE(tris.length, 80);
  tris.forEach((t, i) => {
    const o = 84 + i * 50 + 12;
    t.flat().forEach((n, j) => buf.writeFloatLE(n, o + j * 4));
  });
  return buf;
}

function pyramidStl() {
  const a = [-1, 0, -1], b = [1, 0, -1], c = [1, 0, 1], d = [-1, 0, 1], top = [0, 1.6, 0];
  return stlFromTriangles([[a, c, b], [a, d, c], [a, b, top], [b, c, top], [c, d, top], [d, a, top]]);
}

function torusPly(R = 1, r = 0.35, nu = 32, nv = 16) {
  const verts = [];
  const faces = [];
  for (let i = 0; i < nu; i++) {
    for (let j = 0; j < nv; j++) {
      const u = (i / nu) * Math.PI * 2;
      const v = (j / nv) * Math.PI * 2;
      const x = (R + r * Math.cos(v)) * Math.cos(u);
      const z = (R + r * Math.cos(v)) * Math.sin(u);
      const y = r * Math.sin(v) + r;
      const col = [Math.round(120 + 100 * Math.cos(u)), Math.round(140 + 80 * Math.sin(v)), 220];
      verts.push(`${x.toFixed(4)} ${y.toFixed(4)} ${z.toFixed(4)} ${col.join(' ')}`);
      const a = i * nv + j;
      const b = ((i + 1) % nu) * nv + j;
      const c = ((i + 1) % nu) * nv + ((j + 1) % nv);
      const d = i * nv + ((j + 1) % nv);
      faces.push(`3 ${a} ${d} ${c}`, `3 ${a} ${c} ${b}`);
    }
  }
  return `ply\nformat ascii 1.0\nelement vertex ${verts.length}\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nelement face ${faces.length}\nproperty list uchar int vertex_indices\nend_header\n${verts.join('\n')}\n${faces.join('\n')}\n`;
}

await ensureUser('admin@example.com', '運営チーム', 'admin');
const demoId = await ensureUser('demo@example.com', 'デモ作者', 'user');

const samples = [
  { title: 'シンプルな木箱', category: 'prop', license: 'CC0-1.0', tags: ['箱', 'ローポリ', '小物'], file: 'crate.obj', data: boxObj(),
    description: 'ゲームの背景に置ける、シンプルな箱です。\n8頂点・6面のローポリモデル。' },
  { title: 'ピラミッド', category: 'architecture', license: 'CC-BY-4.0', tags: ['建物', 'ローポリ'], file: 'pyramid.stl', data: pyramidStl(),
    description: '3Dプリントの練習用にも使えるピラミッド形状です。' },
  { title: 'カラフルなドーナツ', category: 'food', license: 'CC-BY-NC-4.0', tags: ['食べ物', '頂点カラー'], file: 'donut.ply', data: torusPly(),
    description: '頂点カラー付きのトーラス（ドーナツ）です。非営利でご利用ください。' },
];

for (const s of samples) {
  const exists = db.prepare('SELECT 1 FROM models WHERE title = ? AND deleted_at IS NULL').get(s.title);
  if (exists) continue;
  const ext = path.extname(s.file).slice(1);
  const stored = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
  const data = Buffer.from(s.data);
  fs.writeFileSync(path.join(config.uploadDir, 'models', stored), data);
  createModel(db, {
    userId: demoId, title: s.title, description: s.description, category: s.category, license: s.license, tags: s.tags,
    fileName: s.file, storedName: stored, format: ext, size: data.length, visibility: 'public',
  });
}
db.close();
console.log(`デモデータを作成しました。ログイン: admin@example.com / demo@example.com（パスワード: ${DEV_PASSWORD}）`);
