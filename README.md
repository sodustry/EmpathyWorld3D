# FreeWorld3D

ユーザーが3Dモデルを無料で公開・共有し、公開モデルを誰でも無料でダウンロードして利用できる Web サービスです。
仕様は [要件定義書.md](要件定義書.md) を参照してください。

## 主な機能

| 要件 | 内容 |
|---|---|
| FR-01 アカウント | 登録・ログイン・ログアウト、プロフィール編集、パスワード変更、退会（データ削除） |
| FR-02 モデル投稿 | GLB / glTF / VRM / OBJ / STL / PLY / FBX / ZIP の投稿、編集、公開・非公開、削除。権利確認と利用条件への同意が必須 |
| FR-03 利用条件 | 商用利用・改変・再配布・作者表示の可否を一目で表示。作者表示の例も表示 |
| FR-04 閲覧・検索 | キーワード・カテゴリ・タグ検索、新着/人気順、three.js による 3D プレビュー（非対応形式はその旨を表示） |
| FR-05 ダウンロード | 未ログインでも無料でダウンロード。非公開・削除済み・公開停止中は不可 |
| FR-06 通報・モデレーション | 通報（未ログイン可）、運営画面で公開停止・削除・投稿者への連絡・投稿制限・利用停止 |
| NFR-01 セキュリティ | scrypt でのパスワード保存、CSRF 対策、CSP 等のセキュリティヘッダー、レート制限、ファイル形式・内容・ウイルス検査、監査ログ |
| NFR-02 性能・容量 | アップロード進捗表示、1ファイル・ユーザーごとの容量上限 |
| NFR-03 可用性 | バックアップスクリプト、メンテナンスモード、サイト全体のお知らせ表示 |
| NFR-04 ユーザビリティ | PC / スマートフォン対応、原因と次の対応が分かるエラー表示 |
| NFR-05 プライバシー | 利用規約・プライバシーポリシー・投稿ガイドライン・ヘルプ（権利侵害の申し立て手順）を掲載 |

運営方針は「そこまで厳しくしない」に合わせ、**投稿は事前審査なしで即時公開**し、**通報だけでは自動で非公開にしない**（運営者が確認して判断する）設計にしています。

## 技術構成

- Node.js 22.13 以上（開発は 24）/ Express 5 / EJS（サーバー描画）
- データベース: Node.js 組み込みの SQLite（`node:sqlite`。ネイティブビルド不要）
- 3D プレビュー: three.js
- ウイルス検査: 組み込み検査（実行ファイル・スクリプトの混入、EICAR、ZIP の危険なファイル・パス・展開サイズ）＋ ClamAV（`CLAMD_HOST` を設定した場合）

## 使い方

```bash
npm install
npm run seed:dev   # 開発用のデモアカウントとサンプルモデルを作成（任意）
npm start          # http://localhost:3000
npm test           # 受け入れ基準の結合テスト
```

開発用デモアカウント（`seed:dev` で作成。本番では使わないこと）は `scripts/seed-dev.js` の先頭に記載しています。

### 運営者アカウントの作成

```bash
npm run create-admin -- admin@your-domain.example 運営
```

既存ユーザーのメールアドレスを指定すると、そのユーザーを運営者にします。運営メニューは右上のユーザーメニュー →「運営メニュー」(`/admin`) です。

### バックアップと復元

```bash
npm run backup     # backups/<日時>/ に DB とモデルファイルを保存（BACKUP_KEEP 件まで保持、既定 14）
```

復元はサーバーを停止し、`data/freeworld3d.db` と `data/uploads/` をバックアップの内容で置き換えてから起動します。
定期実行（cron / タスクスケジューラ）と別ストレージへの転送は運用環境で設定してください。

### Docker（ClamAV 付き）

```bash
docker compose up -d --build
docker compose exec app node scripts/create-admin.js admin@your-domain.example
```

HTTPS は前段のリバースプロキシで終端してください（`NODE_ENV=production` で Cookie が Secure になり、HSTS が有効になります）。

## 環境変数

| 変数 | 既定値 | 説明 |
|---|---|---|
| `PORT` | 3000 | 待ち受けポート |
| `NODE_ENV` | development | `production` で Secure Cookie・HSTS を有効化 |
| `DATA_DIR` | `./data` | DB とアップロードファイルの保存先 |
| `BACKUP_DIR` | `./backups` | バックアップの保存先 |
| `MAX_MODEL_MB` | 100 | 1ファイルの上限 |
| `MAX_THUMBNAIL_MB` | 5 | サムネイル画像の上限 |
| `USER_QUOTA_MB` | 1024 | ユーザーごとの保存容量 |
| `CLAMD_HOST` / `CLAMD_PORT` | （なし）/ 3310 | ClamAV (clamd) の接続先。設定時は接続できないと投稿を受け付けない |
| `TRUST_PROXY` | 本番時 1 | リバースプロキシの段数（IP 記録・レート制限用） |
| `MAINTENANCE_MODE` | 0 | `1` で閲覧・ダウンロード以外を停止して案内を表示 |
| `CONTACT_EMAIL` | support@example.com | 問い合わせ窓口として表示するアドレス |
| `SITE_NAME` | FreeWorld3D | サイト名 |

## サービス開始前に決めること（要件定義書 §11）

実装では仮の値・草案を入れています。確定したら次の場所を更新してください。

- 標準ライセンスと条件 → `src/catalog.js` の `LICENSES`、`views/pages/licenses.ejs`（法務確認が必要）
- 利用規約・権利侵害申し立ての手順 → `views/pages/terms.ejs`、`views/pages/help.ejs`（画面に「草案」と表示しています）
- 対応形式・アーカイブの扱い → `src/catalog.js` の `FORMATS`、`src/files.js`
- 容量上限 → 環境変数 `MAX_MODEL_MB` / `USER_QUOTA_MB`
- 登録方式 → 現在はメールアドレス＋パスワード（メール確認なし）。メール確認や外部認証は未実装
- 対象地域・言語・年齢制限 → 現在は日本語のみ・日時は日本時間表示
- データ保存期間・バックアップ頻度・稼働目標 → `views/pages/privacy.ejs` と運用設定

## ディレクトリ構成

```
src/            サーバー（app.js, auth.js, files.js=ファイル検査, models.js, routes/）
views/          画面テンプレート（pages/=規約など, admin/=運営画面）
public/         CSS・クライアント JS（viewer.js=3Dプレビュー）
scripts/        create-admin / backup / seed-dev
test/           受け入れ基準の結合テスト
```
