// ClamAV（clamd）との連携。本物と同じく「送信側が接続を閉じたら応答しない」偽の clamd で確かめる
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { scanWithClamd } from '../src/files.js';

let server;
let port;
let tmp;
const EICAR = Buffer.from('WDVPIVAlQEFQWzRcUFpYNTQoUF4pN0NDKTd9JEVJQ0FSLVNUQU5EQVJELUFOVElWSVJVUy1URVNULUZJTEUhJEgrSCo=', 'base64');

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ew3d-clamd-'));
  server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let clientClosed = false;
    sock.on('end', () => {
      clientClosed = true;
    });
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      const header = 'zINSTREAM\0';
      if (buf.length < header.length) return;
      // かたまり（長さ4バイト＋本体）を読み、長さ0が来たら判定
      let pos = header.length;
      const body = [];
      while (pos + 4 <= buf.length) {
        const len = buf.readUInt32BE(pos);
        if (len === 0) {
          const data = Buffer.concat(body);
          setTimeout(() => {
            if (clientClosed || sock.destroyed) return; // 本物の clamd と同じく、閉じられていたら応答しない
            sock.end(data.includes(EICAR) ? 'stream: Eicar-Test-Signature FOUND\0' : 'stream: OK\0');
          }, 20);
          return;
        }
        if (pos + 4 + len > buf.length) return;
        body.push(buf.subarray(pos + 4, pos + 4 + len));
        pos += 4 + len;
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('問題のないファイルは OK', async () => {
  const file = path.join(tmp, 'clean.bin');
  fs.writeFileSync(file, Buffer.alloc(300_000, 7)); // 複数のかたまりに分かれる大きさ
  assert.deepEqual(await scanWithClamd(file, { host: '127.0.0.1', port }), { clean: true, detail: 'stream: OK' });
});

test('ウイルスが見つかれば clean: false', async () => {
  const file = path.join(tmp, 'infected.bin');
  // Windows Defender などに消されないよう、ファイルには逆順で書いて読み取り時に戻す
  fs.writeFileSync(file, Buffer.from(EICAR).reverse());
  const original = fs.createReadStream;
  fs.createReadStream = (p, opts) => {
    const s = original(p, opts);
    return s.map ? s.map((chunk) => Buffer.from(chunk).reverse()) : s;
  };
  try {
    const result = await scanWithClamd(file, { host: '127.0.0.1', port });
    assert.equal(result.clean, false);
    assert.match(result.detail, /FOUND$/);
  } finally {
    fs.createReadStream = original;
  }
});

test('接続できなければエラーにする（投稿は受け付けない側に倒れる）', async () => {
  const file = path.join(tmp, 'x.bin');
  fs.writeFileSync(file, 'x');
  await assert.rejects(scanWithClamd(file, { host: '127.0.0.1', port: 1, timeoutMs: 2000 }));
});
