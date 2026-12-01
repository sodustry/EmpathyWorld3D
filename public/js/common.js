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
