// モデルファイルを読み込み、描画用の三角形リストに変換する（Node 上で three.js のローダーを使う）。
// ブラウザーの機能（画像の読み込みなど）は使えないため、テクスチャは PNG だけ自前で展開する。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as THREE from 'three';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import yauzl from 'yauzl';
import { decodePng } from './png.js';

// FBX などがテクスチャを読もうとしても、ブラウザーの画像読み込みを使わずに空のテクスチャを返す
THREE.TextureLoader.prototype.load = function load() {
  return new THREE.Texture();
};

const NEUTRAL = [0.48, 0.53, 0.6]; // 色の指定がないモデルの色（リニア値。明るい青みのグレー）
const MAX_TRIANGLES = 1_500_000;
const ZIP_PRIORITY = ['glb', 'vrm', 'gltf', 'fbx', 'obj', 'stl', 'ply'];

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

// ---- glTF / GLB / VRM ----

function splitGlb(buf) {
  if (buf.toString('latin1', 0, 4) !== 'glTF') throw new Error('not glb');
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
  let bin = null;
  const binStart = 20 + jsonLen;
  if (binStart + 8 <= buf.length && buf.readUInt32LE(binStart + 4) === 0x004e4942) {
    bin = buf.subarray(binStart + 8, binStart + 8 + buf.readUInt32LE(binStart));
  }
  return { json, bin };
}

function joinGlb(json, bin) {
  let j = Buffer.from(JSON.stringify(json));
  j = Buffer.concat([j, Buffer.alloc((4 - (j.length % 4)) % 4, 0x20)]);
  const parts = [Buffer.alloc(20), j];
  if (bin) {
    const padded = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4)]);
    const h = Buffer.alloc(8);
    h.writeUInt32LE(padded.length, 0);
    h.writeUInt32LE(0x004e4942, 4);
    parts.push(h, padded);
  }
  const out = Buffer.concat(parts);
  out.write('glTF', 0, 'latin1');
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(j.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  return out;
}

function imageBytes(json, bin, imageIndex) {
  const image = json.images?.[imageIndex];
  if (!image) return null;
  if (typeof image.uri === 'string' && image.uri.startsWith('data:')) {
    const comma = image.uri.indexOf(',');
    return Buffer.from(image.uri.slice(comma + 1), 'base64');
  }
  if (image.bufferView !== undefined) {
    const view = json.bufferViews?.[image.bufferView];
    const buffer = json.buffers?.[view?.buffer ?? 0];
    let data = bin;
    if (buffer?.uri?.startsWith('data:')) data = Buffer.from(buffer.uri.slice(buffer.uri.indexOf(',') + 1), 'base64');
    if (!data || !view) return null;
    const start = view.byteOffset ?? 0;
    return data.subarray(start, start + view.byteLength);
  }
  return null;
}

/** テクスチャ参照を外した glTF と、材質ごとのベースカラー画像（PNG のみ展開）を返す。 */
function prepareGltf(json, bin) {
  const textures = new Map(); // materialIndex -> { image | null, hadTexture }
  (json.materials ?? []).forEach((mat, i) => {
    const ref = mat.pbrMetallicRoughness?.baseColorTexture;
    if (!ref) return;
    const tex = json.textures?.[ref.index];
    const source = tex?.source ?? tex?.extensions?.EXT_texture_webp?.source;
    let image = null;
    const bytes = source !== undefined ? imageBytes(json, bin, source) : null;
    if (bytes) image = decodePng(Buffer.from(bytes));
    textures.set(i, { image, hadTexture: true });
  });
  delete json.images;
  delete json.textures;
  delete json.samplers;
  for (const mat of json.materials ?? []) {
    const pbr = mat.pbrMetallicRoughness ?? {};
    delete pbr.baseColorTexture;
    delete pbr.metallicRoughnessTexture;
    delete mat.normalTexture;
    delete mat.occlusionTexture;
    delete mat.emissiveTexture;
    delete mat.extensions;
  }
  if (json.extensionsRequired) {
    json.extensionsRequired = json.extensionsRequired.filter((e) => !/texture/i.test(e));
  }
  return textures;
}

function parseGltf(data) {
  return new Promise((resolve, reject) => {
    new GLTFLoader().parse(data, '', resolve, reject);
  });
}

async function loadGltf(buf, isText) {
  let json;
  let bin = null;
  if (isText) json = JSON.parse(buf.toString('utf8'));
  else ({ json, bin } = splitGlb(buf));
  const textures = prepareGltf(json, bin);
  const gltf = isText ? await parseGltf(JSON.stringify(json)) : await parseGltf(toArrayBuffer(joinGlb(json, bin)));
  const materialTextures = new Map();
  gltf.scene.traverse((o) => {
    if (!o.isMesh) return;
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
      const assoc = gltf.parser.associations.get(m);
      if (assoc && textures.has(assoc.materials)) materialTextures.set(m, textures.get(assoc.materials));
    }
  });
  return { object: gltf.scene, materialTextures };
}

// ---- ZIP（中のモデルを 1 つ選んで描画する） ----

function extractFirstModel(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    // 一覧を読み終えた後に中身を開くため、自動では閉じない
    yauzl.open(zipPath, { lazyEntries: true, autoClose: false }, (err, zip) => {
      if (err) return reject(err);
      const candidates = [];
      zip.on('entry', (e) => {
        const ext = path.extname(e.fileName).slice(1).toLowerCase();
        if (!e.fileName.endsWith('/') && ZIP_PRIORITY.includes(ext) && e.uncompressedSize < 300 * 1024 * 1024) {
          candidates.push({ entry: e, ext });
        }
        zip.readEntry();
      });
      zip.on('end', () => {
        candidates.sort((a, b) => ZIP_PRIORITY.indexOf(a.ext) - ZIP_PRIORITY.indexOf(b.ext));
        const pick = candidates[0];
        if (!pick) {
          zip.close();
          return resolve(null);
        }
        zip.openReadStream(pick.entry, (err2, stream) => {
          if (err2) {
            zip.close();
            return reject(err2);
          }
          const out = path.join(destDir, `model.${pick.ext}`);
          const ws = fs.createWriteStream(out);
          stream.pipe(ws);
          ws.on('finish', () => {
            zip.close();
            resolve({ file: out, format: pick.ext });
          });
          ws.on('error', reject);
        });
      });
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

// ---- 共通 ----

async function loadObject(file, format) {
  const buf = await fs.promises.readFile(file);
  switch (format) {
    case 'glb':
    case 'vrm':
      return loadGltf(buf, false);
    case 'gltf':
      return loadGltf(buf, true);
    case 'obj':
      return { object: new OBJLoader().parse(buf.toString('utf8')) };
    case 'stl':
      return { object: new THREE.Mesh(new STLLoader().parse(toArrayBuffer(buf)), new THREE.MeshStandardMaterial()) };
    case 'ply': {
      const geometry = new PLYLoader().parse(toArrayBuffer(buf));
      const material = new THREE.MeshStandardMaterial({ vertexColors: Boolean(geometry.getAttribute('color')) });
      if (!geometry.index && geometry.getAttribute('position').count % 3 !== 0) return { object: new THREE.Points(geometry, material) };
      return { object: new THREE.Mesh(geometry, material) };
    }
    case 'fbx':
      return { object: new FBXLoader().parse(toArrayBuffer(buf), '') };
    case 'zip': {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ew3d-thumb-'));
      try {
        const inner = await extractFirstModel(file, dir);
        return inner ? await loadObject(inner.file, inner.format) : null;
      } finally {
        await fs.promises.rm(dir, { recursive: true, force: true });
      }
    }
    default:
      return null;
  }
}

function materialColor(material, hasTexture) {
  const c = material?.color;
  if (!c) return NEUTRAL;
  const isWhite = c.r > 0.99 && c.g > 0.99 && c.b > 0.99;
  // 色指定のない（白い）材質は、のっぺりしないよう少し色を付ける。テクスチャがあればそのまま掛け合わせる
  if (isWhite && !hasTexture && !material.vertexColors) return NEUTRAL;
  return [c.r, c.g, c.b];
}

/**
 * ファイルを読み込んで描画用データにする。描けるものがなければ null。
 * 戻り値: { tris: 三角形数, pos, nrm, col, uv, tex(Int16), textures, points }
 */
export async function loadRenderScene(file, format) {
  const loaded = await loadObject(file, format);
  if (!loaded?.object) return null;
  const { object, materialTextures = new Map() } = loaded;
  object.updateMatrixWorld(true);

  const textures = [];
  const textureIndex = new Map();
  const triData = { pos: [], nrm: [], col: [], uv: [], tex: [] };
  const points = [];
  let triCount = 0;
  const v = new THREE.Vector3();
  const n = new THREE.Vector3();
  const normalMatrix = new THREE.Matrix3();

  object.traverse((o) => {
    if (triCount > MAX_TRIANGLES) return;
    const geometry = o.geometry;
    const posAttr = geometry?.getAttribute?.('position');
    if (!posAttr) return;
    const colorAttr = geometry.getAttribute('color');
    if (o.isPoints) {
      for (let i = 0; i < posAttr.count; i++) {
        v.fromBufferAttribute(posAttr, i).applyMatrix4(o.matrixWorld);
        const c = colorAttr ? [colorAttr.getX(i), colorAttr.getY(i), colorAttr.getZ(i)] : NEUTRAL;
        points.push(v.x, v.y, v.z, c[0], c[1], c[2]);
      }
      return;
    }
    if (!o.isMesh) return;
    const normalAttr = geometry.getAttribute('normal');
    const uvAttr = geometry.getAttribute('uv');
    const index = geometry.index;
    normalMatrix.getNormalMatrix(o.matrixWorld);
    const materials = Array.isArray(o.material) ? o.material : [o.material];
    const groups = geometry.groups.length
      ? geometry.groups
      : [{ start: 0, count: index ? index.count : posAttr.count, materialIndex: 0 }];

    for (const group of groups) {
      const material = materials[group.materialIndex ?? 0] ?? materials[0];
      const texInfo = materialTextures.get(material);
      let tIdx = -1;
      if (texInfo?.image && uvAttr) {
        if (!textureIndex.has(texInfo.image)) {
          textureIndex.set(texInfo.image, textures.length);
          textures.push(texInfo.image);
        }
        tIdx = textureIndex.get(texInfo.image);
      }
      const base = materialColor(material, tIdx >= 0 || Boolean(texInfo?.hadTexture));
      const useVertexColors = Boolean(colorAttr && material?.vertexColors);
      const end = Math.min(group.start + group.count, index ? index.count : posAttr.count);
      for (let k = group.start; k + 2 < end; k += 3) {
        triCount++;
        for (let corner = 0; corner < 3; corner++) {
          const i = index ? index.getX(k + corner) : k + corner;
          v.fromBufferAttribute(posAttr, i).applyMatrix4(o.matrixWorld);
          triData.pos.push(v.x, v.y, v.z);
          if (normalAttr) {
            n.fromBufferAttribute(normalAttr, i).applyMatrix3(normalMatrix).normalize();
            triData.nrm.push(n.x, n.y, n.z);
          } else triData.nrm.push(NaN, NaN, NaN);
          if (useVertexColors) triData.col.push(colorAttr.getX(i) * base[0], colorAttr.getY(i) * base[1], colorAttr.getZ(i) * base[2]);
          else triData.col.push(base[0], base[1], base[2]);
          if (tIdx >= 0) triData.uv.push(uvAttr.getX(i), uvAttr.getY(i));
          else triData.uv.push(0, 0);
        }
        triData.tex.push(tIdx);
      }
    }
  });

  if (triCount === 0 && points.length === 0) return null;
  return {
    tris: triCount,
    pos: Float32Array.from(triData.pos),
    nrm: Float32Array.from(triData.nrm),
    col: Float32Array.from(triData.col),
    uv: Float32Array.from(triData.uv),
    tex: Int16Array.from(triData.tex),
    textures,
    points: Float32Array.from(points),
  };
}
