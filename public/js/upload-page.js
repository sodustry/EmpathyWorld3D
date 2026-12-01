import { PREVIEW_FORMATS, createViewer, webglAvailable } from './viewer.js';

const form = document.getElementById('upload-form');
const modelInput = document.getElementById('model');
const thumbInput = document.getElementById('thumbnail');
const previewBox = document.getElementById('upload-preview');
const viewerRoot = document.getElementById('local-viewer');
const viewerStatus = viewerRoot.querySelector('.viewer-status');
const captureBtn = document.getElementById('capture-thumb');
const capturedImg = document.getElementById('thumb-captured');
const errorsBox = document.getElementById('form-errors');
const progress = document.getElementById('upload-progress');
const progressBar = document.getElementById('upload-progress-bar');
const progressText = document.getElementById('upload-progress-text');
const submitBtn = document.getElementById('upload-submit');

const maxModel = Number(form.dataset.maxModel);
const maxThumb = Number(form.dataset.maxThumb);
const remaining = Number(form.dataset.remaining);

let viewer = null;
let capturedBlob = null;
let previewReady = false; // プレビューが表示できているか

const formatBytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);

function showErrors(errors) {
  errorsBox.hidden = errors.length === 0;
  errorsBox.className = errors.length ? 'flash flash-error' : '';
  errorsBox.replaceChildren();
  if (!errors.length) return;
  const p = document.createElement('p');
  p.innerHTML = '<strong>入力内容を確認してください。</strong>';
  const ul = document.createElement('ul');
  for (const e of errors) {
    const li = document.createElement('li');
    li.textContent = e;
    ul.append(li);
  }
  errorsBox.append(p, ul);
  errorsBox.setAttribute('role', 'alert');
  errorsBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function viewerMessage(text) {
  viewerStatus.hidden = !text;
  viewerStatus.textContent = text;
}

modelInput.addEventListener('change', async () => {
  const file = modelInput.files[0];
  capturedBlob = null;
  previewReady = false;
  capturedImg.hidden = true;
  if (!file) {
    previewBox.hidden = true;
    return;
  }
  if (file.size > maxModel) {
    showErrors([`ファイルサイズが上限（${formatBytes(maxModel)}）を超えています。`]);
    return;
  }
  if (file.size > remaining) {
    showErrors([`保存容量が足りません（残り ${formatBytes(remaining)}）。不要なモデルを削除してください。`]);
    return;
  }
  showErrors([]);
  const titleInput = document.getElementById('title');
  if (!titleInput.value) titleInput.value = file.name.replace(/\.[^.]+$/, '').slice(0, 100);

  const ext = file.name.split('.').pop().toLowerCase();
  previewBox.hidden = false;
  captureBtn.hidden = true;
  if (!PREVIEW_FORMATS.includes(ext)) {
    viewerMessage(`${ext.toUpperCase()} 形式はプレビューに対応していません。投稿はできます。`);
    return;
  }
  if (!webglAvailable()) {
    viewerMessage('お使いのブラウザーは 3D 表示に対応していないため、プレビューできません。');
    return;
  }
  viewerMessage('プレビューを準備しています…');
  try {
    viewer ??= createViewer(viewerRoot);
    await viewer.load(await file.arrayBuffer(), ext);
    viewerMessage('');
    captureBtn.hidden = false;
    previewReady = true;
  } catch (err) {
    console.error(err);
    window.ew3dReportError?.(err, `投稿画面のプレビュー（${ext}）: `);
    viewerMessage('このファイルはプレビューを表示できませんでした。形式が正しいか確認してください（投稿時にもサーバーで検査します）。');
  }
});

captureBtn.addEventListener('click', async () => {
  if (!viewer) return;
  capturedBlob = await viewer.capture(800, 600);
  if (capturedImg.src) URL.revokeObjectURL(capturedImg.src);
  capturedImg.src = URL.createObjectURL(capturedBlob);
  capturedImg.hidden = false;
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!form.reportValidity()) return;
  const thumb = thumbInput.files[0];
  if (thumb && thumb.size > maxThumb) {
    showErrors([`サムネイル画像は ${formatBytes(maxThumb)} 以下にしてください。`]);
    return;
  }
  // サムネイルを選んでいなければ、プレビューの最初の角度から自動で作る（テクスチャ付きできれいに写る）
  if (!thumb && !capturedBlob && previewReady && viewer) {
    try {
      capturedBlob = await viewer.capture(800, 600);
    } catch {
      // 作れなくても投稿は続ける（サーバー側でも自動作成する）
    }
  }
  const data = new FormData(form);
  if (capturedBlob) data.set('thumbnail', capturedBlob, 'thumbnail.png');

  // NFR-02: 大容量ファイルの進行状況と失敗理由を表示する
  const xhr = new XMLHttpRequest();
  xhr.open('POST', form.action);
  xhr.setRequestHeader('Accept', 'application/json');
  xhr.setRequestHeader('X-CSRF-Token', data.get('_csrf'));
  xhr.upload.addEventListener('progress', (e) => {
    if (!e.lengthComputable) return;
    const pct = Math.round((e.loaded / e.total) * 100);
    progressBar.style.width = `${pct}%`;
    progressText.textContent =
      pct < 100 ? `アップロード中… ${pct}%（${formatBytes(e.loaded)} / ${formatBytes(e.total)}）` : 'ファイルを検査しています…';
  });
  xhr.addEventListener('load', () => {
    let body = null;
    try {
      body = JSON.parse(xhr.responseText);
    } catch {
      // HTML のエラーページなど
    }
    if (xhr.status < 300 && body?.ok) {
      progressText.textContent = '完了しました。移動します…';
      window.location.href = body.redirect;
      return;
    }
    progress.hidden = true;
    submitBtn.disabled = false;
    if (xhr.status === 413) showErrors(body?.errors ?? ['ファイルサイズが上限を超えています。']);
    else if (xhr.status === 429) showErrors(['短時間に多くのアップロードが行われました。しばらく待ってから再度お試しください。']);
    else showErrors(body?.errors ?? [`投稿に失敗しました（エラー ${xhr.status}）。時間をおいて再度お試しください。`]);
  });
  xhr.addEventListener('error', () => {
    progress.hidden = true;
    submitBtn.disabled = false;
    showErrors(['通信が切断されたため投稿できませんでした。ネットワーク接続を確認して、もう一度お試しください。']);
  });
  progress.hidden = false;
  progressBar.style.width = '0%';
  progressText.textContent = 'アップロードを開始します…';
  submitBtn.disabled = true;
  showErrors([]);
  xhr.send(data);
});
