import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

/** 一時ディレクトリにアプリを起動する。 */
export async function startServer(overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ew3d-test-'));
  process.env.DISABLE_RATE_LIMIT = '1';
  const mails = [];
  const mailTransport = { send: async (message) => void mails.push(message) };
  const config = loadConfig({
    dataDir,
    env: 'test',
    rateLimit: false,
    dbKey: 'test-key-0123456789abcdef0123456789abcdef',
    mailTransport,
    autoThumbnails: false, // サムネイルの自動作成は、それを確かめるテストでだけ有効にする
    requireAdmin2fa: false,
    monitorIntervalMs: 0,
    retentionIntervalMs: 0, // 保存期限の点検はテストから直接呼ぶ // 定期点検はテストでは動かさない // 運営者の2段階認証の必須化は、それを確かめるテストでだけ有効にする
    ...overrides,
  });
  config.dbPath = path.join(dataDir, 'test.db');
  config.uploadDir = path.join(dataDir, 'uploads');
  config.tmpDir = path.join(dataDir, 'tmp');
  const app = createApp(config);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    app,
    db: app.locals.db,
    config,
    base,
    mails,
    client: () => new Client(base, mails),
    async close() {
      app.locals.thumbnails.stop();
      app.locals.monitor.stop();
      await app.locals.thumbnails.idle();
      await new Promise((r) => server.close(r));
      app.locals.db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** Cookie を保持する簡易 HTTP クライアント。 */
export class Client {
  constructor(base, mails = []) {
    this.base = base;
    this.mails = mails;
    this.cookies = new Map();
  }

  /** 宛先に届いた最新メールから、指定パスのリンク（パス部分）を取り出す。 */
  linkFromMail(to, pathPrefix) {
    const mail = [...this.mails].reverse().find((m) => m.to === to && m.text.includes(pathPrefix));
    if (!mail) return null;
    const start = mail.text.indexOf(pathPrefix);
    return mail.text.slice(start).split(/\s/)[0];
  }

  cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  storeCookies(res) {
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(';');
      const idx = pair.indexOf('=');
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      const expired = attrs.some((a) => /expires=thu, 01 jan 1970/i.test(a.trim())) || value === '';
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async request(method, url, { body, headers = {} } = {}) {
    const res = await fetch(this.base + url, {
      method,
      body,
      redirect: 'manual',
      headers: { cookie: this.cookieHeader(), ...headers },
    });
    this.storeCookies(res);
    return res;
  }

  async get(url, opts) {
    return this.request('GET', url, opts);
  }

  async getText(url) {
    const res = await this.get(url);
    return { res, text: await res.text() };
  }

  /** ページから CSRF トークンを取得する。 */
  async csrf(url = '/') {
    const { text } = await this.getText(url);
    const m = text.match(/name="csrf-token" content="([^"]+)"/);
    if (!m) throw new Error('csrf token not found');
    return m[1];
  }

  async postForm(url, fields, { csrf = true, page = '/' } = {}) {
    const params = new URLSearchParams(fields);
    if (csrf) params.set('_csrf', await this.csrf(page));
    return this.request('POST', url, {
      body: params,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
  }

  async postMultipart(url, fields, files = {}, { csrf = true, json = false } = {}) {
    const form = new FormData();
    if (csrf) form.set('_csrf', await this.csrf());
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    for (const [k, { name, data }] of Object.entries(files)) form.set(k, new Blob([data]), name);
    return this.request('POST', url, { body: form, headers: json ? { accept: 'application/json' } : {} });
  }

  /** 登録する。既定では確認メールのリンクも開いて、確認済みにする。 */
  async signup(email, displayName = 'テスト', password = 'password123', { verify = true } = {}) {
    const res = await this.postForm('/signup', { email, display_name: displayName, password, agree: 'on' });
    if (res.status !== 302) throw new Error(`signup failed: ${res.status} ${await res.text()}`);
    if (verify) {
      const link = this.linkFromMail(email, '/verify-email?token=');
      if (!link) throw new Error('verification mail not found');
      const v = await this.get(link);
      if (v.status !== 302) throw new Error(`verify failed: ${v.status}`);
    }
    return res;
  }

  async login(email, password = 'password123') {
    return this.postForm('/login', { email, password });
  }

  async upload(fields = {}, file = { name: 'cube.glb', data: makeGlb() }, extraFiles = {}) {
    return this.postMultipart(
      '/upload',
      {
        title: 'テストモデル',
        description: '説明文',
        category: 'prop',
        license: 'CC-BY-4.0',
        tags: 'テスト, cube',
        visibility: 'public',
        rights_confirm: 'on',
        terms_agree: 'on',
        ...fields,
      },
      { model: file, ...extraFiles },
    );
  }
}

export function modelIdFrom(res) {
  const loc = res.headers.get('location') ?? '';
  const m = loc.match(/^\/models\/(\d+)$/);
  return m ? Number(m[1]) : null;
}

// ---- テスト用のファイル生成 ----

export function makeGlb() {
  let json = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, scenes: [{ nodes: [] }], scene: 0 }));
  const pad = (4 - (json.length % 4)) % 4;
  json = Buffer.concat([json, Buffer.alloc(pad, 0x20)]);
  const header = Buffer.alloc(12);
  header.write('glTF', 0, 'latin1');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + json.length, 8);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.writeUInt32LE(json.length, 0);
  chunkHeader.writeUInt32LE(0x4e4f534a, 4);
  return Buffer.concat([header, chunkHeader, json]);
}

export function makeBinaryStl(triangles = 1) {
  const buf = Buffer.alloc(84 + triangles * 50);
  buf.write('binary stl', 0, 'latin1');
  buf.writeUInt32LE(triangles, 80);
  return buf;
}

export function makeObj(extra = '') {
  return Buffer.from(`# test\no cube\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n${extra}`);
}

export const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

export function makePng() {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
}

/** 無圧縮 ZIP を作る。 */
export function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(content);
    const nameBuf = Buffer.from(name);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}
