// 利用条件を変更したときだけ、変更への同意欄を表示する。
const form = document.getElementById('upload-form');
const section = document.getElementById('license-change');
const current = form.dataset.currentLicense;
const checkbox = section.querySelector('input[name="terms_agree"]');

function update() {
  const selected = form.querySelector('input[name="license"]:checked')?.value;
  const changed = selected && selected !== current;
  section.hidden = !changed;
  checkbox.required = Boolean(changed);
}
form.addEventListener('change', (e) => {
  if (e.target.name === 'license') update();
});
update();
