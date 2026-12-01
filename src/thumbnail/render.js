// CPU だけで動く簡易レンダラー。GPU やブラウザーのないサーバーでもサムネイルを作れるようにする。
// 透視投影・Z バッファ・頂点ごとのライティング・テクスチャ（遠近補正あり）・2倍の超解像でのアンチエイリアス。
import { encodePng } from './png.js';

const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
// 背景のグラデーション（sRGB で指定し、計算用にリニアへ変換しておく）
const BG_TOP = [0.95, 0.96, 0.97].map(srgbToLinear);
const BG_BOTTOM = [0.86, 0.885, 0.915].map(srgbToLinear);
const LIGHTS = [
  { dir: normalize([-0.45, 0.8, 0.55]), strength: 0.62 }, // 左上手前からの主光源
  { dir: normalize([0.6, 0.25, -0.5]), strength: 0.22 }, // 右奥からの補助光
];
const AMBIENT = 0.42;

function normalize(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

const toSrgb = (x) => (x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055);
const SRGB_TO_LINEAR = new Float32Array(256).map((_, i) => srgbToLinear(i / 255));

/** 画面内に収まるよう、モデルの大きさからカメラを決める（ブラウザーのプレビューと同じ見え方）。 */
function frameCamera(scene, aspect) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const grow = (arr, stride) => {
    for (let i = 0; i < arr.length; i += stride) {
      for (let k = 0; k < 3; k++) {
        const x = arr[i + k];
        if (x < min[k]) min[k] = x;
        if (x > max[k]) max[k] = x;
      }
    }
  };
  grow(scene.pos, 3);
  grow(scene.points, 6);
  const center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const radius = Math.max(Math.hypot(size[0], size[1], size[2]) / 2, 1e-6);
  const fov = (40 * Math.PI) / 180;
  const fit = Math.min(fov, 2 * Math.atan(Math.tan(fov / 2) * aspect));
  const viewDir = normalize([0.6, 0.38, 0.8]);
  const forward = [-viewDir[0], -viewDir[1], -viewDir[2]];
  const right = normalize(cross(forward, [0, 1, 0]));
  const up = cross(right, forward);
  const f = 1 / Math.tan(fov / 2);
  // 写り具合の判定には実際の頂点を使う（多すぎる場合は間引く）
  const samples = [];
  const addSamples = (arr, stride) => {
    const count = arr.length / stride;
    const step = Math.max(1, Math.floor(count / 20000));
    for (let i = 0; i < count; i += step) samples.push([arr[i * stride], arr[i * stride + 1], arr[i * stride + 2]]);
  };
  addSamples(scene.pos, 3);
  addSamples(scene.points, 6);

  const extent = (d) => {
    const eye = [center[0] + viewDir[0] * d, center[1] + viewDir[1] * d, center[2] + viewDir[2] * d];
    let m = 0;
    for (const c of samples) {
      const v = sub(c, eye);
      const z = dot(v, forward);
      if (z <= radius * 0.02) return Infinity;
      m = Math.max(m, Math.abs((dot(v, right) * f) / (z * aspect)), Math.abs((dot(v, up) * f) / z));
    }
    return m;
  };
  // 外接球なら必ず収まる距離を上限に、画面の 85% を占める距離を二分探索で求める
  let hi = (radius / Math.sin(fit / 2)) * 1.02;
  let lo = radius * 0.05;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    if (extent(mid) > 0.85) lo = mid;
    else hi = mid;
  }
  const dist = hi;
  const eye = [center[0] + viewDir[0] * dist, center[1] + viewDir[1] * dist, center[2] + viewDir[2] * dist];
  return { eye, forward, right, up, fov, near: Math.max(dist - radius * 1.5, radius * 0.01) };
}

/**
 * 描画用データ（scene.js の loadRenderScene の結果）を PNG にする。
 */
export function renderThumbnail(scene, { width = 800, height = 600, supersample = 2 } = {}) {
  const W = width * supersample;
  const H = height * supersample;
  const aspect = width / height;
  const cam = frameCamera(scene, aspect);
  const f = 1 / Math.tan(cam.fov / 2);
  const near = Math.max(cam.near, 1e-6);

  const color = new Float32Array(W * H * 3);
  const depth = new Float32Array(W * H).fill(Infinity);
  for (let y = 0; y < H; y++) {
    const t = y / (H - 1);
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 3;
      for (let k = 0; k < 3; k++) color[o + k] = BG_TOP[k] * (1 - t) + BG_BOTTOM[k] * t;
    }
  }

  // ライトはカメラの向きに合わせて回す（どの角度でも見やすいように）
  const lights = LIGHTS.map((l) => ({
    dir: normalize([
      cam.right[0] * l.dir[0] + cam.up[0] * l.dir[1] - cam.forward[0] * l.dir[2],
      cam.right[1] * l.dir[0] + cam.up[1] * l.dir[1] - cam.forward[1] * l.dir[2],
      cam.right[2] * l.dir[0] + cam.up[2] * l.dir[1] - cam.forward[2] * l.dir[2],
    ]),
    strength: l.strength,
  }));

  // 頂点を画面座標へ
  const project = (p) => {
    const d = sub(p, cam.eye);
    const z = dot(d, cam.forward);
    const x = dot(d, cam.right);
    const y = dot(d, cam.up);
    return [((x * f) / (z * aspect) + 1) * 0.5 * W, (1 - (y * f) / z) * 0.5 * H, z];
  };
  const shade = (nrm, viewVec) => {
    // 裏向きの面も見えるよう、カメラ側を向くように法線を反転する
    const nn = dot(nrm, viewVec) > 0 ? [-nrm[0], -nrm[1], -nrm[2]] : nrm;
    let s = AMBIENT;
    for (const l of lights) s += l.strength * Math.max(0, dot(nn, l.dir));
    return s;
  };

  const { pos, nrm, col, uv, tex, textures } = scene;
  for (let t = 0; t < scene.tris; t++) {
    const P = [0, 1, 2].map((c) => [pos[t * 9 + c * 3], pos[t * 9 + c * 3 + 1], pos[t * 9 + c * 3 + 2]]);
    const S = P.map(project);
    if (S[0][2] < near || S[1][2] < near || S[2][2] < near) continue;

    const faceN = normalize(cross(sub(P[1], P[0]), sub(P[2], P[0])));
    const viewVec = normalize(sub(P[0], cam.eye));
    const L = [0, 1, 2].map((c) => {
      const o = t * 9 + c * 3;
      const vn = Number.isNaN(nrm[o]) ? faceN : [nrm[o], nrm[o + 1], nrm[o + 2]];
      return shade(vn, viewVec);
    });

    const minX = Math.max(0, Math.floor(Math.min(S[0][0], S[1][0], S[2][0])));
    const maxX = Math.min(W - 1, Math.ceil(Math.max(S[0][0], S[1][0], S[2][0])));
    const minY = Math.max(0, Math.floor(Math.min(S[0][1], S[1][1], S[2][1])));
    const maxY = Math.min(H - 1, Math.ceil(Math.max(S[0][1], S[1][1], S[2][1])));
    if (minX > maxX || minY > maxY) continue;

    const area = (S[1][0] - S[0][0]) * (S[2][1] - S[0][1]) - (S[2][0] - S[0][0]) * (S[1][1] - S[0][1]);
    if (Math.abs(area) < 1e-12) continue;
    const invW = [1 / S[0][2], 1 / S[1][2], 1 / S[2][2]];
    const texIdx = tex[t];
    const image = texIdx >= 0 ? textures[texIdx] : null;
    const c0 = t * 9;
    const u0 = t * 6;

    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5;
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5;
        let w0 = ((S[1][0] - px) * (S[2][1] - py) - (S[2][0] - px) * (S[1][1] - py)) / area;
        let w1 = ((S[2][0] - px) * (S[0][1] - py) - (S[0][0] - px) * (S[2][1] - py)) / area;
        let w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        // 遠近補正した重み
        const iw = w0 * invW[0] + w1 * invW[1] + w2 * invW[2];
        const z = 1 / iw;
        const idx = y * W + x;
        if (z >= depth[idx]) continue;
        depth[idx] = z;
        w0 = (w0 * invW[0]) * z;
        w1 = (w1 * invW[1]) * z;
        w2 = 1 - w0 - w1;

        const light = w0 * L[0] + w1 * L[1] + w2 * L[2];
        let r = w0 * col[c0] + w1 * col[c0 + 3] + w2 * col[c0 + 6];
        let g = w0 * col[c0 + 1] + w1 * col[c0 + 4] + w2 * col[c0 + 7];
        let b = w0 * col[c0 + 2] + w1 * col[c0 + 5] + w2 * col[c0 + 8];
        if (image) {
          let u = w0 * uv[u0] + w1 * uv[u0 + 2] + w2 * uv[u0 + 4];
          let v = w0 * uv[u0 + 1] + w1 * uv[u0 + 3] + w2 * uv[u0 + 5];
          u -= Math.floor(u);
          v -= Math.floor(v);
          const tx = Math.min(image.width - 1, (u * image.width) | 0);
          const ty = Math.min(image.height - 1, (v * image.height) | 0);
          const to = (ty * image.width + tx) * 4;
          r *= SRGB_TO_LINEAR[image.data[to]];
          g *= SRGB_TO_LINEAR[image.data[to + 1]];
          b *= SRGB_TO_LINEAR[image.data[to + 2]];
        }
        const o = idx * 3;
        color[o] = r * light;
        color[o + 1] = g * light;
        color[o + 2] = b * light;
      }
    }
  }

  // 点群（PLY の点など）は小さな四角で描く
  const pts = scene.points;
  const radius = Math.max(1, Math.round(supersample * 1.5));
  for (let i = 0; i < pts.length; i += 6) {
    const s = project([pts[i], pts[i + 1], pts[i + 2]]);
    if (s[2] < near) continue;
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const x = Math.round(s[0]) + dx;
        const y = Math.round(s[1]) + dy;
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const idx = y * W + x;
        if (s[2] >= depth[idx]) continue;
        depth[idx] = s[2];
        color[idx * 3] = pts[i + 3];
        color[idx * 3 + 1] = pts[i + 4];
        color[idx * 3 + 2] = pts[i + 5];
      }
    }
  }

  // 縮小しながら sRGB に変換（超解像の分を平均してなめらかにする）
  const out = new Uint8Array(width * height * 3);
  const n = supersample * supersample;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let k = 0; k < 3; k++) {
        let sum = 0;
        for (let sy = 0; sy < supersample; sy++) {
          for (let sx = 0; sx < supersample; sx++) {
            const v = color[((y * supersample + sy) * W + (x * supersample + sx)) * 3 + k];
            sum += toSrgb(Math.min(1, Math.max(0, v)));
          }
        }
        out[(y * width + x) * 3 + k] = Math.round((sum / n) * 255);
      }
    }
  }
  return encodePng(width, height, out);
}
