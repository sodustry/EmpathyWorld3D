// サムネイルの自動作成
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { decodePng, encodePng } from '../src/thumbnail/png.js';
import { generateThumbnail } from '../src/thumbnails.js';
import { makeBinaryStl, makeGlb, makeObj, makePng, makeZip, modelIdFrom, startServer } from './helpers.js';

let tmp;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ew3d-thumb-test-'));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function writeTmp(name, data) {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, data);
  return p;
}

const CUBE_OBJ = Buffer.from(
  `v -1 0 -1\nv 1 0 -1\nv 1 2 -1\nv -1 2 -1\nv -1 0 1\nv 1 0 1\nv 1 2 1\nv -1 2 1\n` +
    `f 1 2 3 4\nf 5 8 7 6\nf 1 5 6 2\nf 2 6 7 3\nf 3 7 8 4\nf 5 1 4 8\n`,
);

/** テクスチャ（単色 PNG）付きの四角形 1 枚の GLB。 */
function makeTexturedGlb(rgb) {
  const tex = encodePng(2, 2, Uint8Array.from([...rgb, ...rgb, ...rgb, ...rgb]));
  const positions = new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]);
  const uvs = new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const pad = (b) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
  const parts = [pad(Buffer.from(positions.buffer)), pad(Buffer.from(uvs.buffer)), pad(Buffer.from(indices.buffer)), pad(tex)];
  const offsets = [];
  let off = 0;
  for (const p of parts) {
    offsets.push(off);
    off += p.length;
  }
  const bin = Buffer.concat(parts);
  const json = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, doubleSided: true }],
    textures: [{ source: 0 }],
    images: [{ bufferView: 3, mimeType: 'image/png' }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: offsets[0], byteLength: 48 },
      { buffer: 0, byteOffset: offsets[1], byteLength: 32 },
      { buffer: 0, byteOffset: offsets[2], byteLength: 12 },
      { buffer: 0, byteOffset: offsets[3], byteLength: tex.length },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-1, -1, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' },
    ],
  };
  let j = Buffer.from(JSON.stringify(json));
  j = Buffer.concat([j, Buffer.alloc((4 - (j.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(20);
  header.write('glTF', 0, 'latin1');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + j.length + 8 + bin.length, 8);
  header.writeUInt32LE(j.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, j, binHeader, bin]);
}

const pixel = (img, x, y) => Array.from(img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 3));

async function render(name, data, format) {
  const result = await generateThumbnail(writeTmp(name, data), format);
  assert.equal(result.ok, true, result.reason);
  const img = decodePng(result.png);
  assert.equal(img.width, 800);
  assert.equal(img.height, 600);
  return img;
}

describe('描画', () => {
  test('PNG の書き出しと読み込みが一致する', () => {
    const rgb = Uint8Array.from({ length: 3 * 3 * 3 }, (_, i) => (i * 29) % 256);
    const img = decodePng(encodePng(3, 3, rgb));
    assert.deepEqual(pixel(img, 2, 1), Array.from(rgb.subarray(15, 18)));
  });

  test('OBJ の立方体は中央に写り、背景と区別できる', async () => {
    const img = await render('cube.obj', CUBE_OBJ, 'obj');
    const center = pixel(img, 400, 300);
    const corner = pixel(img, 5, 5);
    assert.notDeepEqual(center, corner);
    assert.ok(corner.every((c) => c > 220), `背景は明るい: ${corner}`);
  });

  test('GLB のテクスチャの色がサムネイルに出る', async () => {
    const img = await render('red.glb', makeTexturedGlb([220, 30, 30]), 'glb');
    const [r, g, b] = pixel(img, 400, 300);
    assert.ok(r > 120 && r > g * 2 && r > b * 2, `赤く写る: ${[r, g, b]}`);
  });

  test('STL・ZIP 内の OBJ も描ける', async () => {
    const stl = Buffer.alloc(84 + 50);
    stl.writeUInt32LE(1, 80);
    [[0, 0, 1], [-1, -1, 0], [1, -1, 0], [0, 1, 0]].flat().forEach((v, i) => stl.writeFloatLE(v, 84 + i * 4));
    const s = await render('tri.stl', stl, 'stl');
    assert.notDeepEqual(pixel(s, 400, 330), pixel(s, 5, 5));
    const z = await render('pack.zip', makeZip({ 'readme.txt': 'x', 'model/cube.obj': CUBE_OBJ }), 'zip');
    assert.notDeepEqual(pixel(z, 400, 300), pixel(z, 5, 5));
  });

  test('描けるものがない・壊れたファイルは失敗として返し、落ちない', async () => {
    assert.equal((await generateThumbnail(writeTmp('empty.glb', makeGlb()), 'glb')).ok, false);
    assert.equal((await generateThumbnail(writeTmp('broken.glb', Buffer.from('not a model')), 'glb')).ok, false);
    assert.equal((await generateThumbnail(writeTmp('flat.stl', makeBinaryStl(1)), 'stl')).ok, true); // 退化した三角形でも落ちない
    assert.equal((await generateThumbnail(writeTmp('nomodel.zip', makeZip({ 'a.txt': 'x' })), 'zip')).ok, false);
  });

  test('時間がかかりすぎたら打ち切る', async () => {
    const result = await generateThumbnail(writeTmp('slow.obj', CUBE_OBJ), 'obj', { timeoutMs: 1 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'timeout');
  });
});

describe('投稿との連携', () => {
  let ctx;
  let owner;
  before(async () => {
    ctx = await startServer({ autoThumbnails: true });
    owner = ctx.client();
    await owner.signup('thumb-owner@example.com');
  });
  after(async () => {
    await ctx.close();
  });
  const row = (id) => ctx.db.prepare('SELECT thumbnail_name, thumbnail_auto, thumbnail_failed_at FROM models WHERE id = ?').get(id);

  test('サムネイルなしで投稿すると、サーバーが自動で作る', async () => {
    const id = modelIdFrom(await owner.upload({ title: '自動サムネイル' }, { name: 'cube.obj', data: CUBE_OBJ }));
    await ctx.app.locals.thumbnails.idle();
    assert.equal(row(id).thumbnail_auto, 1);
    const res = await ctx.client().get(`/models/${id}/thumbnail`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(decodePng(Buffer.from(await res.arrayBuffer())).width, 800);
  });

  test('サムネイル付きで投稿したら、自動では作らない', async () => {
    const id = modelIdFrom(await owner.upload({ title: '手動サムネイル' }, { name: 'cube.obj', data: CUBE_OBJ }, { thumbnail: { name: 't.png', data: makePng() } }));
    await ctx.app.locals.thumbnails.idle();
    assert.equal(row(id).thumbnail_auto, 0);
    assert.ok(row(id).thumbnail_name);
  });

  test('描けないモデルは仮の画像のままで、何度も試さない', async () => {
    const id = modelIdFrom(await owner.upload({ title: '描けないモデル' }, { name: 'empty.glb', data: makeGlb() }));
    await ctx.app.locals.thumbnails.idle();
    assert.equal(row(id).thumbnail_name, null);
    assert.ok(row(id).thumbnail_failed_at);
    const res = await ctx.client().get(`/models/${id}/thumbnail`);
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /no-thumbnail\.svg/);
    assert.equal(ctx.app.locals.thumbnails.backfill(), 0);
  });

  test('サムネイルのない既存モデルもまとめて作れる', async () => {
    const id = modelIdFrom(await owner.upload({ title: '既存モデル' }, { name: 'cube.obj', data: CUBE_OBJ }));
    await ctx.app.locals.thumbnails.idle();
    ctx.db.prepare('UPDATE models SET thumbnail_name = NULL, thumbnail_auto = 0 WHERE id = ?').run(id);
    assert.equal(ctx.app.locals.thumbnails.backfill(), 1);
    await ctx.app.locals.thumbnails.idle();
    assert.equal(row(id).thumbnail_auto, 1);
  });

  test('投稿者は詳細画面からサムネイルを差し替えられ、他人はできない', async () => {
    const id = modelIdFrom(await owner.upload({ title: '差し替えテスト' }, { name: 'cube.obj', data: CUBE_OBJ }));
    await ctx.app.locals.thumbnails.idle();
    const before = row(id).thumbnail_name;

    const page = await owner.getText(`/models/${id}`);
    assert.match(page.text, /data-owner="1"/);
    const res = await owner.postMultipart(`/models/${id}/thumbnail`, {}, { thumbnail: { name: 't.png', data: makePng() } }, { json: true });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
    assert.notEqual(row(id).thumbnail_name, before);
    assert.equal(row(id).thumbnail_auto, 0);
    assert.equal(fs.existsSync(path.join(ctx.config.uploadDir, 'thumbs', before)), false); // 古い画像は消える

    const bad = await owner.postMultipart(`/models/${id}/thumbnail`, {}, { thumbnail: { name: 't.png', data: Buffer.from('not an image') } }, { json: true });
    assert.equal(bad.status, 400);

    const other = ctx.client();
    await other.signup('thumb-other@example.com');
    assert.doesNotMatch((await other.getText(`/models/${id}`)).text, /data-owner="1"/);
    const denied = await other.postMultipart(`/models/${id}/thumbnail`, {}, { thumbnail: { name: 't.png', data: makePng() } }, { json: true });
    assert.equal(denied.status, 403);
    const guest = await ctx.client().postMultipart(`/models/${id}/thumbnail`, {}, { thumbnail: { name: 't.png', data: makePng() } }, { json: true });
    assert.equal(guest.status, 302);
  });
});
