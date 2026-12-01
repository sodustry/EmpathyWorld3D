// サムネイル作成用のワーカースレッド。重い処理（読み込み・描画）で Web サーバーを止めないために別スレッドで動かす。
import { parentPort, workerData } from 'node:worker_threads';
import { renderThumbnail } from './render.js';
import { loadRenderScene } from './scene.js';

try {
  const scene = await loadRenderScene(workerData.file, workerData.format);
  if (!scene) {
    parentPort.postMessage({ ok: false, reason: 'empty' });
  } else {
    const png = renderThumbnail(scene, { width: workerData.width ?? 800, height: workerData.height ?? 600 });
    // Buffer はメモリを共有していることがあり転送できないため、コピーを送る
    parentPort.postMessage({ ok: true, png: new Uint8Array(png) });
  }
} catch (err) {
  parentPort.postMessage({ ok: false, reason: String(err?.message ?? err) });
}
