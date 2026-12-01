import { createViewer, fetchWithProgress, webglAvailable } from './viewer.js';

const root = document.getElementById('viewer');
const startBtn = document.getElementById('viewer-start');
const status = root?.querySelector('.viewer-status');
const help = document.querySelector('.viewer-help');

function showStatus(text) {
  status.hidden = !text;
  status.textContent = text;
}

startBtn?.addEventListener('click', async () => {
  if (!webglAvailable()) {
    showStatus('お使いのブラウザーは 3D 表示（WebGL）に対応していないため、プレビューできません。ダウンロードしてご確認ください。');
    return;
  }
  root.querySelector('.viewer-overlay').hidden = true;
  showStatus('読み込み中…');
  try {
    const buffer = await fetchWithProgress(root.dataset.src, (p) => showStatus(`読み込み中… ${Math.round(p * 100)}%`));
    showStatus('表示を準備しています…');
    const viewer = createViewer(root);
    await viewer.load(buffer, root.dataset.format);
    root.querySelector('.viewer-poster').hidden = true;
    showStatus('');
    help.hidden = false;
  } catch (err) {
    console.error(err);
    showStatus('このモデルはプレビューを表示できませんでした。ファイルはダウンロードしてお使いのソフトで開けます。');
  }
});
