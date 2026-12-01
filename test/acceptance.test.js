// 要件定義書 §10 受け入れ基準に対応する結合テスト
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { EICAR, makeBinaryStl, makeGlb, makeObj, makePng, makeZip, modelIdFrom, startServer } from './helpers.js';

let ctx;
before(async () => {
  ctx = await startServer({ maxModelBytes: 1024 * 1024, userQuotaBytes: 3 * 1024 * 1024 });
});
after(async () => {
  await ctx.close();
});

let seq = 0;
async function newUser(name = 'ユーザー') {
  const c = ctx.client();
  seq++;
  await c.signup(`user${seq}@example.com`, `${name}${seq}`);
  return c;
}

async function newAdmin() {
  const c = await newUser('運営');
  ctx.db.prepare("UPDATE users SET role = 'admin' WHERE email = ?").run(`user${seq}@example.com`);
  return c;
}

describe('アカウント (FR-01)', () => {
  test('登録・ログアウト・ログインができる', async () => {
    const c = ctx.client();
    await c.signup('login-test@example.com', 'ログイン太郎');
    let { text } = await c.getText('/');
    assert.match(text, /ログイン太郎/);

    const out = await c.postForm('/logout', {});
    assert.equal(out.status, 302);
    ({ text } = await c.getText('/'));
    assert.doesNotMatch(text, /ログイン太郎/);

    const bad = await c.login('login-test@example.com', 'wrong-password');
    assert.equal(bad.status, 401);
    const ok = await c.login('login-test@example.com');
    assert.equal(ok.status, 302);
    ({ text } = await c.getText('/'));
    assert.match(text, /ログイン太郎/);
  });

  test('パスワードは平文で保存されない', () => {
    const row = ctx.db.prepare('SELECT password_hash FROM users WHERE email = ?').get('login-test@example.com');
    assert.match(row.password_hash, /^scrypt\$/);
    assert.doesNotMatch(row.password_hash, /password123/);
  });

  test('プロフィールを編集できる', async () => {
    const c = await newUser();
    const res = await c.postForm('/settings/profile', { display_name: '新しい名前', bio: 'よろしく', website: 'https://example.com' }, { page: '/settings' });
    assert.equal(res.status, 302);
    const { text } = await c.getText('/settings');
    assert.match(text, /新しい名前/);
    assert.match(text, /よろしく/);
  });

  test('CSRF トークンのない POST は拒否される', async () => {
    const c = await newUser();
    const res = await c.postForm('/settings/profile', { display_name: 'x' }, { csrf: false });
    assert.equal(res.status, 403);
  });
});

describe('受け入れ基準', () => {
  test('ユーザーがモデルを投稿し、公開状態を管理できる', async () => {
    const c = await newUser();
    const res = await c.upload({ title: '公開管理テスト', visibility: 'public' });
    assert.equal(res.status, 302);
    const id = modelIdFrom(res);
    assert.ok(id);

    // 非公開にする
    let r = await c.postForm(`/models/${id}/visibility`, { visibility: 'private' });
    assert.equal(r.status, 302);
    assert.equal(ctx.db.prepare('SELECT visibility FROM models WHERE id = ?').get(id).visibility, 'private');

    // 再び公開する
    r = await c.postForm(`/models/${id}/visibility`, { visibility: 'public' });
    assert.equal(ctx.db.prepare('SELECT visibility FROM models WHERE id = ?').get(id).visibility, 'public');

    // 編集する
    r = await c.postMultipart(`/models/${id}/edit`, {
      title: '編集後のタイトル',
      description: '新しい説明',
      category: 'vehicle',
      license: 'CC-BY-4.0',
      tags: 'a b',
      visibility: 'public',
    });
    assert.equal(r.status, 302);
    const { text } = await c.getText(`/models/${id}`);
    assert.match(text, /編集後のタイトル/);
    assert.match(text, /新しい説明/);
  });

  test('利用条件と権利確認を完了しない限り、モデルを投稿・公開できない', async () => {
    const c = await newUser();
    const before = ctx.db.prepare('SELECT COUNT(*) AS n FROM models').get().n;

    let res = await c.upload({ title: '権利未確認', rights_confirm: '' });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /権利を保有している/);

    res = await c.upload({ title: '利用条件未同意', terms_agree: '' });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /同意が必要/);

    res = await c.upload({ title: 'ライセンス未選択', license: '' });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /利用条件（ライセンス）を選択/);

    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM models').get().n, before);
  });

  test('利用条件の変更には同意が必要で、変更は監査ログに残る', async () => {
    const c = await newUser();
    const id = modelIdFrom(await c.upload({ title: 'ライセンス変更', license: 'CC-BY-4.0' }));
    const fields = { title: 'ライセンス変更', category: 'prop', license: 'CC0-1.0', visibility: 'public' };
    let r = await c.postMultipart(`/models/${id}/edit`, fields);
    assert.equal(r.status, 400);
    r = await c.postMultipart(`/models/${id}/edit`, { ...fields, terms_agree: 'on' });
    assert.equal(r.status, 302);
    const log = ctx.db.prepare("SELECT detail FROM audit_logs WHERE action = 'model.license_change' AND target_id = ?").get(id);
    assert.deepEqual(JSON.parse(log.detail), { from: 'CC-BY-4.0', to: 'CC0-1.0' });
  });

  test('未ログインの利用者も公開モデルの詳細と利用条件を閲覧でき、無料でダウンロードできる', async () => {
    const owner = await newUser('作者');
    const glb = makeGlb();
    const id = modelIdFrom(await owner.upload({ title: '誰でも見られるモデル', license: 'CC-BY-NC-4.0' }, { name: 'free.glb', data: glb }));

    const guest = ctx.client();
    const { res, text } = await guest.getText(`/models/${id}`);
    assert.equal(res.status, 200);
    assert.match(text, /誰でも見られるモデル/);
    assert.match(text, /CC BY-NC 4.0/);
    assert.match(text, /商用利用不可/);
    assert.match(text, /改変可/);
    assert.match(text, /再配布可/);
    assert.match(text, /作者表示必要/);
    assert.match(text, /作者1?\d*/);
    assert.match(text, /無料でダウンロード/);

    const dl = await guest.get(`/models/${id}/download`);
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-disposition'), /attachment/);
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), glb);
    assert.equal(ctx.db.prepare('SELECT download_count FROM models WHERE id = ?').get(id).download_count, 1);
  });

  test('公開モデルは一覧とキーワード・カテゴリ・タグ検索に表示される (FR-04)', async () => {
    const c = await newUser();
    await c.upload({ title: 'ユニークな宇宙船ZX', category: 'vehicle', tags: 'スペース, sf' });
    const guest = ctx.client();
    assert.match((await guest.getText('/')).text, /ユニークな宇宙船ZX/);
    assert.match((await guest.getText('/?q=%E5%AE%87%E5%AE%99%E8%88%B9ZX')).text, /ユニークな宇宙船ZX/);
    assert.match((await guest.getText('/?category=vehicle')).text, /ユニークな宇宙船ZX/);
    assert.doesNotMatch((await guest.getText('/?category=food')).text, /ユニークな宇宙船ZX/);
    assert.match((await guest.getText('/?tag=sf')).text, /ユニークな宇宙船ZX/);
  });

  test('非公開・削除済みモデルは一覧・検索に表示されず、ダウンロードもできない', async () => {
    const owner = await newUser();
    const privateId = modelIdFrom(await owner.upload({ title: '秘密のモデルAAA', visibility: 'private' }));
    const deletedId = modelIdFrom(await owner.upload({ title: '削除するモデルBBB' }));
    const del = await owner.postForm(`/models/${deletedId}/delete`, {});
    assert.equal(del.status, 302);

    const guest = ctx.client();
    for (const url of ['/', '/?q=AAA', '/?q=BBB', '/?category=prop']) {
      const { text } = await guest.getText(url);
      assert.doesNotMatch(text, /秘密のモデルAAA/);
      assert.doesNotMatch(text, /削除するモデルBBB/);
    }
    for (const id of [privateId, deletedId]) {
      assert.equal((await guest.get(`/models/${id}`)).status, 404);
      assert.equal((await guest.get(`/models/${id}/download`)).status, 404);
      assert.equal((await guest.get(`/models/${id}/file`)).status, 404);
    }
    // 他のログインユーザーからも見えない
    const other = await newUser();
    assert.equal((await other.get(`/models/${privateId}/download`)).status, 404);
    // 投稿者本人は非公開モデルを確認できるが、削除済みは見られない
    assert.equal((await owner.get(`/models/${privateId}`)).status, 200);
    assert.equal((await owner.get(`/models/${deletedId}`)).status, 404);
    // 削除済みはファイルも消えている
    assert.equal(ctx.db.prepare('SELECT stored_name FROM models WHERE id = ?').get(deletedId).stored_name, null);
  });

  test('投稿者本人以外は編集・削除できない', async () => {
    const owner = await newUser();
    const id = modelIdFrom(await owner.upload({ title: '他人のモデル' }));
    const other = await newUser();
    assert.equal((await other.get(`/models/${id}/edit`)).status, 403);
    assert.equal((await other.postForm(`/models/${id}/delete`, {})).status, 403);
    assert.equal((await other.postForm(`/models/${id}/visibility`, { visibility: 'private' })).status, 403);
    assert.equal(ctx.db.prepare('SELECT deleted_at FROM models WHERE id = ?').get(id).deleted_at, null);
  });

  test('通報を運営者が確認し、対象モデルを非公開化できる (FR-06)', async () => {
    const owner = await newUser('投稿者');
    const id = modelIdFrom(await owner.upload({ title: '通報されるモデルCCC' }));

    const guest = ctx.client();
    const rep = await guest.postForm(`/models/${id}/report`, { reason: 'copyright', details: '私の作品の無断転載です', contact: 'owner@example.org' }, { page: `/models/${id}` });
    assert.equal(rep.status, 302);
    const report = ctx.db.prepare('SELECT * FROM reports WHERE model_id = ?').get(id);
    assert.equal(report.status, 'open');
    // 寛容な運営方針: 通報だけでは自動で非公開にならない
    assert.equal((await guest.get(`/models/${id}`)).status, 200);

    // 一般ユーザーは運営画面に入れない
    assert.equal((await owner.get('/admin')).status, 403);

    const admin = await newAdmin();
    const { text } = await admin.getText('/admin');
    assert.match(text, /通報されるモデルCCC/);

    const res = await admin.postForm(`/admin/reports/${report.id}`, {
      decision: 'resolve',
      model_action: 'hide',
      user_action: 'none',
      note: '権利確認中のため一時停止',
      message: '権利侵害の申し立てがありました。ご確認ください。',
    });
    assert.equal(res.status, 302);

    assert.equal(ctx.db.prepare('SELECT moderation FROM models WHERE id = ?').get(id).moderation, 'hidden');
    assert.equal(ctx.db.prepare('SELECT status FROM reports WHERE id = ?').get(report.id).status, 'resolved');
    assert.doesNotMatch((await guest.getText('/?q=CCC')).text, /通報されるモデルCCC/);
    assert.equal((await guest.get(`/models/${id}`)).status, 404);
    assert.equal((await guest.get(`/models/${id}/download`)).status, 404);
    // 公開停止中は投稿者もダウンロードできないが、詳細で理由を確認できる
    assert.equal((await owner.get(`/models/${id}/download`)).status, 404);
    const ownerView = await owner.getText(`/models/${id}`);
    assert.match(ownerView.text, /公開停止されています/);
    assert.match(ownerView.text, /権利確認中のため一時停止/);
    // 投稿者への連絡が届いている
    assert.match((await owner.getText('/me/messages')).text, /権利侵害の申し立てがありました/);
    // 監査ログに記録されている
    const actions = ctx.db.prepare('SELECT action FROM audit_logs WHERE target_id = ? OR target_id = ?').all(id, report.id).map((r) => r.action);
    assert.ok(actions.includes('admin.model_hide'));
    assert.ok(actions.includes('admin.report_resolve'));

    // 公開停止を解除できる
    await admin.postForm(`/admin/models/${id}`, { action: 'unhide' });
    assert.equal((await guest.get(`/models/${id}`)).status, 200);
  });

  test('運営者はアカウントを制限・利用停止できる', async () => {
    const target = await newUser('対象');
    const email = `user${seq}@example.com`;
    const userId = ctx.db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
    const id = modelIdFrom(await target.upload({ title: '停止ユーザーのモデルDDD' }));
    const admin = await newAdmin();

    await admin.postForm(`/admin/users/${userId}`, { status: 'restricted', reason: 'ガイドライン違反' });
    const blocked = await target.upload({ title: '制限中の投稿' });
    assert.equal(blocked.status, 403);
    assert.match(await blocked.text(), /投稿機能が制限されています/);

    await admin.postForm(`/admin/users/${userId}`, { status: 'suspended', reason: '繰り返しの違反' });
    // セッションは無効化され、ログインもできない
    assert.equal((await target.get('/upload')).status, 302);
    const login = await target.login(email);
    assert.equal(login.status, 403);
    // 利用停止ユーザーのモデルは公開されない
    assert.equal((await ctx.client().get(`/models/${id}`)).status, 404);
  });

  describe('不正な形式・上限超過・検査で問題のあるファイルを拒否し、理由を示す', () => {
    const cases = [
      ['未対応の拡張子', { name: 'model.txt', data: Buffer.from('hello') }, /形式には対応していません/],
      ['拡張子を偽装した実行ファイル', { name: 'evil.glb', data: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]) }, /実行ファイル/],
      ['壊れた GLB', { name: 'broken.glb', data: Buffer.from('not a glb file at all') }, /GLB\/VRM ファイルの形式が正しくありません/],
      ['ウイルス検査で検出 (EICAR)', { name: 'virus.obj', data: makeObj(`# ${EICAR}\n`) }, /ウイルス検査で問題が検出/],
      ['上限超過', { name: 'big.stl', data: makeBinaryStl(25_000) }, /上限/],
      ['ZIP 内の実行ファイル', { name: 'pack.zip', data: makeZip({ 'model.obj': makeObj(), 'setup.exe': 'MZ....' }) }, /実行ファイル・スクリプト/],
      ['ZIP 内の EICAR', { name: 'pack2.zip', data: makeZip({ 'model.obj': makeObj(), 'readme.txt': EICAR }) }, /ウイルス検査で問題が検出/],
      ['ZIP のパストラバーサル', { name: 'pack3.zip', data: makeZip({ '../model.obj': makeObj() }) }, /不正なパス/],
      ['外部参照付き glTF', { name: 'ext.gltf', data: Buffer.from(JSON.stringify({ asset: { version: '2.0' }, buffers: [{ uri: 'scene.bin', byteLength: 4 }] })) }, /外部ファイル/],
    ];
    for (const [label, file, pattern] of cases) {
      test(label, async () => {
        const c = await newUser();
        const before = ctx.db.prepare('SELECT COUNT(*) AS n FROM models').get().n;
        const res = await c.upload({ title: label }, file);
        assert.ok(res.status === 400 || res.status === 413, `status ${res.status}`);
        assert.match(await res.text(), pattern);
        assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM models').get().n, before);
      });
    }

    test('JSON (XHR) 投稿でも理由が返る', async () => {
      const c = await newUser();
      const res = await c.postMultipart(
        '/upload',
        { title: 'x', category: 'prop', license: 'CC0-1.0', visibility: 'public', rights_confirm: 'on', terms_agree: 'on' },
        { model: { name: 'a.exe', data: Buffer.from('MZ') } },
        { json: true },
      );
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.match(body.errors[0], /形式には対応していません/);
    });

    test('ユーザーごとの保存容量の上限を超える投稿は拒否される', async () => {
      const c = await newUser();
      const big = makeBinaryStl(19_000); // 約 0.95MB
      for (let i = 0; i < 3; i++) assert.equal((await c.upload({ title: `容量${i}` }, { name: 'a.stl', data: big })).status, 302);
      const res = await c.upload({ title: '容量超過' }, { name: 'a.stl', data: big });
      assert.equal(res.status, 413);
      assert.match(await res.text(), /保存容量の上限/);
    });
  });

  test('対応形式（OBJ / STL / ZIP）とサムネイル付きで投稿できる', async () => {
    const c = await newUser();
    for (const file of [
      { name: 'tri.obj', data: makeObj() },
      { name: 'tri.stl', data: makeBinaryStl(2) },
      { name: 'pack.zip', data: makeZip({ 'model/tri.obj': makeObj(), 'model/tex.png': makePng() }) },
    ]) {
      const res = await c.upload({ title: file.name }, file, { thumbnail: { name: 't.png', data: makePng() } });
      assert.equal(res.status, 302, `${file.name}: ${res.status}`);
      const id = modelIdFrom(res);
      const thumb = await ctx.client().get(`/models/${id}/thumbnail`);
      assert.equal(thumb.status, 200);
      assert.equal(thumb.headers.get('content-type'), 'image/png');
    }
  });

  test('アカウントを削除すると投稿モデルも非公開・削除される (NFR-05)', async () => {
    const c = await newUser();
    const id = modelIdFrom(await c.upload({ title: '退会ユーザーのモデル' }));
    const res = await c.postForm('/settings/delete', { password: 'password123' }, { page: '/settings' });
    assert.equal(res.status, 302);
    assert.equal((await ctx.client().get(`/models/${id}`)).status, 404);
    assert.ok(ctx.db.prepare('SELECT deleted_at FROM models WHERE id = ?').get(id).deleted_at);
  });

  test('ログイン後のリダイレクト先は同一サイト内に限られる', async () => {
    const c = ctx.client();
    await c.signup('redirect@example.com');
    await c.postForm('/logout', {});
    const res = await c.postForm('/login', { email: 'redirect@example.com', password: 'password123', next: '//evil.example.com' }, { page: '/login' });
    assert.equal(res.headers.get('location'), '/');
  });
});
