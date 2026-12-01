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
    if (root.dataset.owner === '1') enableThumbnailButton(viewer);
  } catch (err) {
    console.error(err);
    window.ew3dReportError?.(err, `3Dプレビュー（${root.dataset.format}）: `);
    showStatus('このモデルはプレビューを表示できませんでした。ファイルはダウンロードしてお使いのソフトで開けます。');
  }
});

// 投稿者だけ: 今の角度をサムネイルにする
function enableThumbnailButton(viewer) {
  const tools = document.getElementById('thumb-tools');
  const button = document.getElementById('set-thumbnail');
  const status = document.getElementById('set-thumbnail-status');
  tools.hidden = false;
  button.addEventListener('click', async () => {
    button.disabled = true;
    status.textContent = '保存しています…';
    try {
      const blob = await viewer.capture(800, 600);
      const data = new FormData();
      data.set('thumbnail', blob, 'thumbnail.png');
      const res = await fetch(root.dataset.thumbnailEndpoint, {
        method: 'POST',
        body: data,
        headers: { Accept: 'application/json', 'X-CSRF-Token': document.querySelector('meta[name="csrf-token"]').content },
        credentials: 'same-origin',
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.ok) throw new Error(body?.errors?.[0] ?? `エラー ${res.status}`);
      root.querySelector('.viewer-poster').src = body.url;
      status.textContent = 'サムネイルを更新しました。';
    } catch (err) {
      status.textContent = `サムネイルを保存できませんでした: ${err.message}`;
    } finally {
      button.disabled = false;
    }
  });
}
