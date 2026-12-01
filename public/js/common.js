// 取り消せない操作の前に確認する。
document.addEventListener('submit', (e) => {
  const message = e.target.dataset?.confirm;
  if (message && !window.confirm(message)) e.preventDefault();
});
document.addEventListener('click', (e) => {
  const btn = e.target.closest?.('[data-confirm-click]');
  if (btn && !window.confirm(btn.dataset.confirmClick)) e.preventDefault();
  const back = e.target.closest?.('[data-back]');
  if (back && window.history.length > 1) {
    e.preventDefault();
    window.history.back();
  }
});
// ユーザーメニューを外側クリックで閉じる
document.addEventListener('click', (e) => {
  for (const d of document.querySelectorAll('details.user-menu[open]')) {
    if (!d.contains(e.target)) d.removeAttribute('open');
  }
});
// 予備コードなどをクリップボードにコピーする
document.addEventListener('click', async (e) => {
  const btn = e.target.closest?.('[data-copy]');
  if (!btn) return;
  const text = [...document.getElementById(btn.dataset.copy).querySelectorAll('code')].map((c) => c.textContent).join('\n');
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'コピーしました';
  } catch {
    btn.textContent = 'コピーできませんでした。手で書き写してください';
  }
});
// このサイトのスクリプトで起きたエラーを運営に知らせる（個人情報は送らない。1ページ 5 件まで）
(() => {
  let sent = 0;
  const report = (message, stack) => {
    if (sent >= 5 || !message || !navigator.sendBeacon) return;
    sent++;
    const body = JSON.stringify({ message: String(message).slice(0, 500), stack: String(stack ?? '').slice(0, 3000), page: location.pathname });
    navigator.sendBeacon('/errors/client', new Blob([body], { type: 'application/json' }));
  };
  // 画面側で捕まえたエラー（3D プレビューの失敗など）も送れるようにする
  window.ew3dReportError = (err, context = '') => report(`${context}${err?.message ?? err}`, err?.stack);
  window.addEventListener('error', (e) => {
    // 拡張機能や外部のスクリプトのエラーは無視する
    if (!e.filename || !e.filename.startsWith(location.origin) || e.message === 'Script error.') return;
    report(e.message, e.error?.stack ?? `${e.filename}:${e.lineno}:${e.colno}`);
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    if (r?.stack && !String(r.stack).includes(location.origin)) return;
    report(r?.message ?? String(r), r?.stack);
  });
})();
