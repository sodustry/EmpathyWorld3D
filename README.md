# EmpathyWorld3D

[![CI](https://github.com/sodustry/FreeWorld3D-/actions/workflows/ci.yml/badge.svg)](https://github.com/sodustry/FreeWorld3D-/actions/workflows/ci.yml)

ユーザーが3Dモデルを無料で公開・共有し、公開モデルを誰でも無料でダウンロードして利用できる Web サービスです。
仕様は [要件定義書.md](要件定義書.md) を参照してください。

## 主な機能

| 要件 | 内容 |
|---|---|
| FR-01 アカウント | 登録・メールアドレス確認・ログイン・ログアウト、パスワード再設定（メール）、メールアドレス変更、2段階認証（運営者は必須）、プロフィール編集、パスワード変更、退会（データ削除） |
| FR-02 モデル投稿 | GLB / glTF / VRM / OBJ / STL / PLY / FBX / ZIP の投稿、編集、公開・非公開、削除。権利確認と利用条件への同意が必須 |
| FR-03 利用条件 | 商用利用・改変・再配布・作者表示の可否を一目で表示。作者表示の例も表示 |
| FR-04 閲覧・検索 | キーワード・カテゴリ・タグ検索、新着/人気順、three.js による 3D プレビュー（非対応形式はその旨を表示）、サムネイルの自動作成 |
| FR-05 ダウンロード | 未ログインでも無料でダウンロード。非公開・削除済み・公開停止中は不可 |
| FR-06 通報・モデレーション | 通報（未ログイン可）と運営者へのメール通知、運営画面で公開停止・削除・投稿者への連絡・投稿制限・利用停止 |
| NFR-01 セキュリティ | データベースファイル全体の暗号化、scrypt でのパスワード保存、CSRF 対策、CSP 等のセキュリティヘッダー、レート制限、ファイル形式・内容・ウイルス検査、監査ログ |
| NFR-02 性能・容量 | アップロード進捗表示、1ファイル・ユーザーごとの容量上限 |
| NFR-03 可用性 | エラーの記録と通知、稼働状況の画面、定期点検（空き容量・エラー率・バックアップ）、死活監視（/healthz）、毎日の暗号化バックアップと外部ストレージ（S3 互換）への保存・失敗通知・復元スクリプト、メンテナンスモード、サイト全体のお知らせ表示 |
| NFR-04 ユーザビリティ | PC / スマートフォン対応、原因と次の対応が分かるエラー表示 |
| NFR-05 プライバシー | 利用規約・プライバシーポリシー・投稿ガイドライン・ヘルプ（権利侵害の申し立て手順）を掲載 |

運営方針は「そこまで厳しくしない」に合わせ、**投稿は事前審査なしで即時公開**し、**通報だけでは自動で非公開にしない**（運営者が確認して判断する）設計にしています。

## 技術構成

- Node.js 22 以上（開発は 24）/ Express 5 / EJS（サーバー描画）
- データベース: 暗号化 SQLite（`better-sqlite3-multiple-ciphers`。ChaCha20-Poly1305 でファイル全体を暗号化）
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

### 自動テスト（CI）

GitHub Actions（`.github/workflows/ci.yml`）で、`main` へのプッシュとプルリクエストのたびに次を自動実行します。結果は GitHub の「Actions」タブと、README 上部のバッジで確認できます。

- Node.js 22 と 24 でのテスト（`npm test`）
- Docker イメージのビルドと、本番設定での起動確認（`/healthz` の応答と、HTTP から HTTPS への転送）

### データベースの暗号化と鍵の管理

会員情報（メールアドレス・パスワードのハッシュ・IP アドレスの記録など）を含むデータベースファイルは、全体が暗号化されています。
暗号化キーがなければ、ファイルを持ち出されても中身は読めません。

- **本番**: 環境変数 `DB_ENCRYPTION_KEY`（32文字以上）が必須です。未設定だと起動しません。キーは次のように作成します。
  ```bash
  openssl rand -hex 32
  ```
  キーはデータベースと**別の場所**（サーバーの環境変数、クラウドのシークレット管理など）で保管し、Git には絶対に入れないでください。
- **開発**: `DB_ENCRYPTION_KEY` が未設定なら、プロジェクト直下に `.dbkey` を自動作成して使います（Git 管理外）。
- **キーを紛失するとデータは復元できません。** キーのバックアップは、データのバックアップとは別に保管してください。
- 暗号化前の古いデータベースは、起動時に自動で暗号化されます。
- 暗号化の対象はデータベースです。アップロードされたモデルファイル（`data/uploads/`）は公開を前提としたデータのため暗号化していません。

### メール送信（メール確認・パスワード再設定）

- 登録するとメールアドレス確認のメールが届きます。確認が済むまで、ログインと閲覧はできますがモデルは投稿できません（リンクの有効期限は24時間）。
- ログイン画面の「パスワードを忘れた方」から、再設定用のリンク（有効期限1時間・1回限り）をメールで受け取れます。再設定すると全端末でログアウトされ、変更通知メールが届きます。
- **本番**: `SMTP_HOST` などの SMTP 設定と、メール内リンク用の `BASE_URL`（例: `https://empathyworld3d.example`）が必須です。未設定だと起動しません。
- **開発**: SMTP を設定しなければメールは送信されず、`data/mail-outbox/` に `.eml` で保存され、本文（リンク）がサーバーのコンソールに表示されます。
- 「アカウント設定」からメールアドレスを変更できます。新しいアドレスに確認リンク（有効期限24時間）を送り、開かれた時点で切り替えます。古いアドレスには手続きと完了を通知し、古いアドレス宛ての再設定リンクは無効にします。
- メール確認の機能を追加する前から登録済みのアカウントは、確認済みとして扱われます。

### サムネイルの自動作成

サムネイルを付けずに投稿されたモデルにも、自動でサムネイルを付けます。

1. **投稿画面:** サムネイルを選ばずに投稿すると、ブラウザーのプレビューの角度から自動で撮影して使います（テクスチャ付きできれいに写ります）。
2. **サーバー:** それでもサムネイルがない場合（プレビューできない環境・ZIP など）は、サーバーが自動で描きます。GPU やブラウザーは不要で、CPU だけで描画します（GLB / VRM / glTF / OBJ / STL / PLY / FBX、ZIP 内のモデル。テクスチャは PNG のみ反映）。Web サーバーを止めないよう別スレッドで 1 件ずつ処理し、`THUMBNAIL_TIMEOUT_SEC`（既定 60 秒）で打ち切ります。
3. **既存のモデル:** サーバーの起動時に、サムネイルのないモデルの分も裏で作ります。描けなかったモデルは記録し、何度も試しません（`npm run thumbnails -- --retry` でやり直せます）。
4. **差し替え:** 投稿者は詳細画面で 3D プレビューを開き、「この角度をサムネイルにする」で好きな角度に差し替えられます。

### エラーと稼働状況の監視

- **エラーの記録:** サーバーで起きたエラーを記録し、同じエラーは1件にまとめて回数を数えます。運営メニューの「エラー」で一覧でき、直したら「解決済み」にします。ブラウザーで起きたエラー（3D プレビューの失敗など）も記録します。
- **エラーの通知:** 初めてのエラー（と、解決済みにした後の再発）を、運営者全員と `ADMIN_NOTIFY_EMAIL` にメールで知らせます。同じエラーの通知は1時間に1回、全体でも1時間に10通までです。
- **定期点検（5分ごと）:** 保存領域の空きが少ない（`DISK_WARN_PERCENT`＝10% 未満または 1GB 未満）・エラー率が高い（直近1時間で 5% 以上）・バックアップが36時間以上取れていない、のどれかで知らせます（同じ内容は6時間に1回まで）。
- **稼働状況の画面:** 運営メニューの「稼働状況」で、エラー率・応答時間・空き容量・メモリ・DB の大きさ・バックアップの状態を確認できます。
- **チャットへの通知（任意）:** `ALERT_WEBHOOK_URL` に Slack の Incoming Webhook か Discord の Webhook の URL を設定すると、そちらにも送ります。
- **サーバーごと止まったとき:** サイト自身では知らせられないため、外部の監視サービスを使います。たとえば [UptimeRobot](https://uptimerobot.com/)（無料プランあり）に `https://<DOMAIN>/healthz` を登録すると、応答がなくなったときにメールで届きます。`/healthz` は DB と空き容量も確かめ、問題があれば 503 を返します。

### 通報の通知

通報が届くと、運営者アカウント全員（「アカウント設定」で受信を止めた人を除く）と、`ADMIN_NOTIFY_EMAIL` に指定した共有アドレスにメールで知らせます。

- 運営者同士のアドレスが見えないよう、宛先ごとに1通ずつ送ります。
- マルウェア・権利侵害・肖像権の通報は、件名に「至急」が付きます。
- 同じモデルへの未対応の通報が1時間以内にある場合は、通知を省略します（通報が続いてもメールが大量に届かないように）。
- 通報者の連絡先などの個人情報はメールに載せません（運営画面で確認します）。
- メールの送信に失敗しても、通報そのものは受け付けます。

### 2段階認証

認証アプリ（Google Authenticator・Microsoft Authenticator・1Password など）のワンタイムパスワード（TOTP）で、ログインを2段階にできます。

- **運営者は必須:** 設定するまで運営メニューは開けず、設定画面に案内されます（開発中だけ外したい場合は `ADMIN_REQUIRE_2FA=0`）。一般の会員は「アカウント設定」から任意で設定できます。
- 設定時に**予備コード**を10個表示します（1回ずつ使える。ハッシュのみ保存）。認証アプリを使えないときは予備コードでログインできます。
- 同じコードの使い回しはできず、コードを5回続けて間違えるとログインをやり直しになります。パスワードを再設定しても2段階認証は外れません。
- 有効化・解除のときは本人にメールで知らせます。
- **認証アプリも予備コードも使えなくなったとき:** 本人確認のうえ、ほかの運営者が「ユーザー管理」から解除できます。運営者が1人しかいない場合は、サーバー上で次を実行します（監査ログに残ります）。

```bash
npm run reset-2fa -- admin@your-domain.example   # Docker: docker compose exec -u node app node scripts/reset-2fa.js <メール>
```

### 運営者アカウントの作成

```bash
npm run create-admin -- admin@your-domain.example 運営
```

既存ユーザーのメールアドレスを指定すると、そのユーザーを運営者にします。運営メニューは右上のユーザーメニュー →「運営メニュー」(`/admin`) です。

### バックアップと復元

**毎日の自動バックアップ**（Docker では `backup` サービスが担当）

- 毎日 `BACKUP_TIME`（既定 03:00・日本時間）に、DB とアップロードファイルを 1 つのアーカイブ（`.ew3dbak`）にまとめ、**全体を AES-256-GCM で暗号化**して `backups/` に保存します。
- `BACKUP_S3_BUCKET` などを設定すると、**外部ストレージ（S3 互換: AWS S3 / Cloudflare R2 / Backblaze B2 / Wasabi など）にも送ります**。サーバーごと壊れても復元できるよう、設定を強くおすすめします。
- 古いものは自動で消します（サーバー内 `BACKUP_KEEP`＝7世代、外部 `BACKUP_REMOTE_KEEP`＝30世代）。
- 失敗すると運営者（と `ADMIN_NOTIFY_EMAIL`）に「至急」メールで知らせます。運営画面にも最後に成功した日時と、失敗・36時間以上未実行の警告を表示します。
- 暗号化キーは `BACKUP_ENCRYPTION_KEY`（未設定なら `DB_ENCRYPTION_KEY`）です。**キーを紛失するとバックアップから復元できません。**

Docker を使わない場合は、`npm run backup:scheduler` を常駐させるか、cron / タスクスケジューラで `npm run backup` を毎日実行してください。

**手動で今すぐ取る**

```bash
npm run backup                                   # Docker: docker compose exec -u node backup node scripts/backup.js
```

**復元する**

```bash
npm run restore -- backups/empathyworld3d-<日時>.ew3dbak ./restored
```

空のフォルダに展開し、DB が今のキーで開けるかも確かめます（稼働中のデータは書き換えません）。外部ストレージから戻す場合は、先にそのファイルをダウンロードしてから実行します。展開後の戻し方は次のとおりです。

1. サーバーを止める（Docker: `docker compose stop app backup`）
2. 展開した `empathyworld3d.db` を `data/empathyworld3d.db` に、`uploads/` を `data/uploads/` に置き換える（`data/empathyworld3d.db-wal` と `-shm` があれば削除）
3. バックアップ作成時と同じ `DB_ENCRYPTION_KEY` で起動する

### デモ公開（β版・Oracle Cloud・無料）

最初は「デモ公開（β版）」として、[Oracle Cloud の Always Free（ずっと無料の枠）](https://www.oracle.com/jp/cloud/free/)で公開します。普通のサーバーが無料で使えるので、`docker-compose.yml`（HTTPS・定期バックアップ・ウイルス検査つき）をそのまま動かせます。`DEMO_MODE=1` で全ページに「デモ公開中（β版）」の案内が出て、利用規約にデモ期間の特約が加わります。デモ中のアカウントとモデルは正式版にそのまま引き継ぎます。

**用意するもの**（契約はご自身で行ってください）

| 用意するもの | おすすめ | 用途 |
|---|---|---|
| Oracle Cloud のアカウント | 本人確認でカード登録が必要（無料枠の範囲なら請求なし） | サイトを動かすサーバー |
| メール送信 | [Resend](https://resend.com/)（無料枠あり） | メール確認・パスワード再設定・通知 |
| 外部ストレージ | [Cloudflare R2](https://www.cloudflare.com/ja-jp/developer-platform/r2/)（10GB まで無料） | 毎日のバックアップの保管先 |
| ドメイン（任意） | なくても試せる（下の sslip.io） | サイトのアドレス |

**1. サーバーを作る**（Oracle Cloud の画面で）

1. 「インスタンスの作成」で、イメージは **Ubuntu 24.04**、シェイプは **Ampere（VM.Standard.A1.Flex）の OCPU 2・メモリ 12GB**（Always Free の範囲）を選ぶ。
2. 「SSH キー」は「キー・ペアを生成」して秘密キーをダウンロードし、なくさないよう保管する。
3. 作成後、インスタンスの「サブネット」→「セキュリティ・リスト」→「イングレス・ルールの追加」で、ソース `0.0.0.0/0` の **TCP 80・TCP 443・UDP 443** を許可する。
4. 「Out of host capacity（空きがない）」と出たら、時間をおくか、別の可用性ドメイン・リージョン（大阪など）で試す。

**2. サーバーに入って準備する**（PowerShell から）

```powershell
ssh -i <ダウンロードした秘密キー> ubuntu@<サーバーのパブリックIP>
```

サーバーの中で次を実行します（`scripts/oracle-setup.sh` の中身を確認してから実行してください）。

```bash
curl -fsSL https://raw.githubusercontent.com/sodustry/FreeWorld3D-/main/scripts/oracle-setup.sh -o setup.sh
less setup.sh
sudo sh setup.sh
```

Docker のインストール、サーバー内のファイアウォール（80・443 番）の開放、プログラムの取得、設定ファイル `.env` の作成（暗号化キーは自動作成）までを行います。**表示された暗号化キーは必ずパスワード管理アプリなどに控えてください。**

**3. 設定して公開する**

```bash
nano /opt/empathyworld3d/.env     # ACME_EMAIL・SMTP_*・MAIL_FROM・BACKUP_S3_* を書き込む
cd /opt/empathyworld3d && sudo docker compose up -d --build
sudo docker compose exec -u node app node scripts/create-admin.js <メールアドレス> 運営
```

`DOMAIN` には、ドメインを買わずに試せるよう `123-45-67-89.sslip.io` のような名前（サーバーの IP から作る無料の名前）が自動で入っています。このまま `https://123-45-67-89.sslip.io` で公開され、HTTPS の証明書も自動で取れます。独自ドメインを使うときは、DNS をサーバーの IP に向けてから `DOMAIN` を書き換えて `sudo docker compose up -d` し直します。

**更新するとき**: `cd /opt/empathyworld3d && sudo git pull && sudo docker compose up -d --build`

**正式公開に切り替えるとき**: `.env` の `DEMO_MODE=0` にして `sudo docker compose up -d`。データはそのまま残ります。

**注意**: サーバーの OS の更新（`sudo apt update && sudo apt upgrade`）は自分で定期的に行ってください。外部の監視サービス（UptimeRobot など）に `https://<DOMAIN>/healthz` を登録しておくと、止まったときに気づけます。

### 別の公開先: Fly.io（有料・月5〜7ドル程度）

最初は「デモ公開（β版）」として世間に公開します。`DEMO_MODE=1` にすると、全ページの上部に「デモ公開中（β版）」の案内と β 表示が出て、利用規約にデモ期間の特約が加わります。デモ中のアカウントとモデルは、正式版にそのまま引き継ぎます（`DEMO_END_DATE=2027-03-31` のように書くと終了予定日も表示）。

公開先は [Fly.io](https://fly.io/) を想定しています（`fly.toml` を用意済み）。東京リージョンで動き、HTTPS の証明書も自動です。費用の目安は月 5〜7 ドル程度（メモリ 1GB のマシン 1 台＋ディスク 3GB）です。

**用意するもの**（契約はご自身で行ってください）

| 用意するもの | おすすめ | 用途 |
|---|---|---|
| Fly.io のアカウント | 支払い用のカード登録が必要 | サイトを動かす |
| メール送信 | [Resend](https://resend.com/)（無料枠あり・設定が簡単） | メール確認・パスワード再設定・通知 |
| 外部ストレージ | [Cloudflare R2](https://www.cloudflare.com/ja-jp/developer-platform/r2/)（10GB まで無料） | 毎日のバックアップの保管先 |

**手順**（PowerShell）

```powershell
# 1. Fly.io のコマンドを入れて、ログインする
iwr https://fly.io/install.ps1 -useb | iex
fly auth login

# 2. アプリを作る（名前は世界で1つ。決めた名前で fly.toml の app と BASE_URL を書き換える）
fly launch --no-deploy --copy-config --name <アプリ名> --region nrt

# 3. データを置くディスクを作る（3GB）
fly volumes create ew3d_data --region nrt --size 3

# 4. 秘密の設定を登録する（キーは openssl rand -hex 32 などで作り、パスワード管理アプリにも控える）
fly secrets set DB_ENCRYPTION_KEY=<キー> SMTP_HOST=smtp.resend.com SMTP_PORT=587 SMTP_USER=resend SMTP_PASS=<ResendのAPIキー> MAIL_FROM="EmpathyWorld3D <no-reply@<送信用ドメイン>>" BACKUP_S3_BUCKET=<R2のバケット名> BACKUP_S3_ENDPOINT=https://<アカウントID>.r2.cloudflarestorage.com BACKUP_S3_REGION=auto BACKUP_S3_ACCESS_KEY_ID=<R2のキー> BACKUP_S3_SECRET_ACCESS_KEY=<R2の秘密キー>

# 5. 公開する
fly deploy

# 6. 運営者アカウントを作る（パスワードは聞かれたら入力。ログイン後、運営メニューの前に 2 段階認証を設定）
fly ssh console
setpriv --reuid=node --regid=node --init-groups node scripts/create-admin.js <メールアドレス> 運営
exit
```

サーバー上でコマンドを実行するときは、上のように `setpriv --reuid=node --regid=node --init-groups` を付けて node ユーザーで実行してください（root で実行するとファイルの持ち主が変わり、サイトが書き込めなくなることがあります）。

`https://<アプリ名>.fly.dev` で公開されます。独自ドメインを使う場合は `fly certs add <ドメイン>` で証明書を追加し、`BASE_URL` を書き換えます。外部の監視サービス（UptimeRobot など）に `/healthz` を登録しておくと、止まったときに気づけます。

**Fly.io での違い**: HTTPS は Fly.io が担当するので Caddy は使いません。ディスクは 1 台のマシンにしか付けられないため、定期バックアップは Web サーバーの中で動かします（`BACKUP_IN_APP=1`）。メモリを多く使う ClamAV は動かさず、組み込みのファイル検査（実行ファイル・EICAR・ZIP の危険なファイル）だけになります。

**正式公開に切り替えるとき**: `fly.toml` の `DEMO_MODE` を `"0"` にして `fly deploy` するだけです。データはそのまま残ります。

### 本番公開（Docker + HTTPS）

`docker-compose.yml` は **Caddy（HTTPS）＋ アプリ ＋ ClamAV（ウイルス検査）** の構成です。
Caddy が Let's Encrypt の証明書を自動で取得・更新し、`http://` へのアクセスは `https://` に転送します。外部に公開されるのは Caddy の 80/443 番だけで、アプリ（3000番）には外から直接つながりません。

**準備するもの**

1. Docker が動くサーバー（VPS など）
2. 公開ドメイン（例: `empathyworld3d.example`）。DNS の A/AAAA レコードをサーバーの IP アドレスに向けておく
3. サーバーのファイアウォールで 80 番と 443 番を開ける（証明書の取得に 80 番も使います）
4. メール送信サービス（SMTP）

**手順**

```bash
cp .env.example .env
# .env を編集: DOMAIN・ACME_EMAIL・SMTP_* を設定し、DB_ENCRYPTION_KEY には次の出力を貼る
openssl rand -hex 32
docker compose up -d --build
docker compose exec -u node app node scripts/create-admin.js admin@your-domain.example
```

数十秒で `https://<DOMAIN>` から利用できます。証明書は Caddy が期限前に自動更新します（`caddy-data` ボリュームに保存。消すと再取得になります）。

**アプリ側の HTTPS 対策**（`NODE_ENV=production` で有効）

- HTTP で届いたリクエストは `BASE_URL` の HTTPS に転送（死活監視の `/healthz` を除く）
- HSTS（1年）、Cookie の `Secure` 属性、CSP の `upgrade-insecure-requests`
- `BASE_URL` が `https://` でなければ起動しない
- `TRUST_PROXY` で指定した段数のプロキシからの `X-Forwarded-Proto` だけを信頼する

Caddy 以外（nginx、クラウドのロードバランサーなど）で HTTPS を終端する場合も、`X-Forwarded-Proto` を付けて転送し、`TRUST_PROXY` をプロキシの段数に合わせてください。

## 環境変数

| 変数 | 既定値 | 説明 |
|---|---|---|
| `PORT` | 3000 | 待ち受けポート |
| `NODE_ENV` | development | `production` で HTTPS への転送・Secure Cookie・HSTS を有効化 |
| `DB_ENCRYPTION_KEY` | （開発時は `.dbkey` を自動作成） | データベースの暗号化キー。本番では必須（32文字以上） |
| `BASE_URL` | `http://localhost:<PORT>` | 公開 URL（メール内のリンク・HTTPS 転送先）。本番では `https://` 必須（Docker では `DOMAIN` から自動設定） |
| `DOMAIN` / `ACME_EMAIL` | （なし） | Docker 構成のみ。公開ドメインと、証明書の通知を受け取るメールアドレス |
| `SMTP_HOST` / `SMTP_PORT` | （なし）/ 587 | メール送信サーバー。本番では必須 |
| `SMTP_USER` / `SMTP_PASS` | （なし） | SMTP の認証情報 |
| `SMTP_SECURE` | 0 | `1` で最初から TLS 接続（ポート 465 など） |
| `MONITOR_INTERVAL_SEC` | 300 | 定期点検の間隔（0 で止める） |
| `DISK_WARN_PERCENT` | 10 | 保存領域の空きがこの割合を下回ったら知らせる |
| `ALERT_WEBHOOK_URL` | （なし） | 監視の通知を送る Slack / Discord の Webhook URL |
| `RETENTION_DAYS` / `RETENTION_WARN_DAYS` | 30 / 7 | 更新がないとモデルを削除するまでの日数と、予告メールを送る日数 |
| `DEMO_MODE` / `DEMO_END_DATE` | 0 / （なし） | デモ公開（β版）の案内を出す / 終了予定日 |
| `BACKUP_IN_APP` | 0 | 定期バックアップを Web サーバーの中で動かす（Fly.io 向け） |
| `ADMIN_REQUIRE_2FA` | 1 | `0` で運営者の2段階認証の必須化を外す（開発時の確認用。本番では外さない） |
| `AUTO_THUMBNAILS` | 1 | `0` でサーバー側のサムネイル自動作成を止める |
| `THUMBNAIL_TIMEOUT_SEC` | 60 | サムネイル 1 件の作成にかけてよい最大秒数 |
| `ADMIN_NOTIFY_EMAIL` | （なし） | 通報の通知を運営者アカウント以外にも送る宛先（カンマ区切り） |
| `MAIL_FROM` | `EmpathyWorld3D <no-reply@example.com>` | 送信元アドレス |
| `DATA_DIR` | `./data` | DB とアップロードファイルの保存先 |
| `BACKUP_DIR` | `./backups` | バックアップの保存先 |
| `BACKUP_TIME` / `BACKUP_TZ` | 03:00 / Asia/Tokyo | 毎日のバックアップ時刻とタイムゾーン |
| `BACKUP_KEEP` / `BACKUP_REMOTE_KEEP` | 7 / 30 | サーバー内・外部ストレージに残す世代数 |
| `BACKUP_ENCRYPTION_KEY` | （`DB_ENCRYPTION_KEY`） | バックアップの暗号化キー |
| `BACKUP_S3_BUCKET` ほか | （なし） | 外部ストレージ（S3 互換）。`_REGION`・`_ENDPOINT`・`_ACCESS_KEY_ID`・`_SECRET_ACCESS_KEY`・`_PREFIX`・`_FORCE_PATH_STYLE`（`.env.example` 参照） |
| `MAX_MODEL_MB` | 100 | 1ファイルの上限 |
| `MAX_THUMBNAIL_MB` | 5 | サムネイル画像の上限 |
| `USER_QUOTA_MB` | 1024 | ユーザーごとの保存容量 |
| `CLAMD_HOST` / `CLAMD_PORT` | （なし）/ 3310 | ClamAV (clamd) の接続先。設定時は接続できないと投稿を受け付けない |
| `TRUST_PROXY` | 本番時 1 | リバースプロキシの段数（HTTPS 判定・IP 記録・レート制限用） |
| `MAINTENANCE_MODE` | 0 | `1` で閲覧・ダウンロード以外を停止して案内を表示 |
| `CONTACT_EMAIL` | support@example.com | 問い合わせ窓口として表示するアドレス |
| `SITE_NAME` | EmpathyWorld3D | サイト名 |

## サービス開始前に決めること（要件定義書 §11・§12）

| 項目 | 状態 |
|---|---|
| 利用条件（ライセンス） | **決定:** できるだけ緩く。投稿時の既定は CC0（最も自由に使える）。他のライセンスも選べる（`src/catalog.js`） |
| データの保存期間 | **決定:** 期限なく保存。ただしアカウントごとに `RETENTION_DAYS`（30）日に1回以上のログイン・利用で更新が必要。7日前にメールで予告し、期限を過ぎたらその人のモデルを削除（アカウントは残す） |
| 商標「EmpathyWorld3D」 | **確認済み** |
| 利用規約・権利侵害申し立ての手順 | 草案（`views/pages/terms.ejs`・`help.ejs`）。法務確認が必要 |
| 容量の上限 | 検討中（`MAX_MODEL_MB` / `USER_QUOTA_MB`） |
| サーバー・ドメイン・メール送信・外部ストレージ | 検討中 |
| 暗号化キーとバックアップの保管先 | 検討中 |
| 対象地域・言語・年齢制限 | 現在は日本語のみ・日時は日本時間表示 |

## ディレクトリ構成

```
src/            サーバー（app.js, auth.js, files.js=ファイル検査, models.js, backup.js, thumbnail/=サムネイル描画, routes/）
views/          画面テンプレート（pages/=規約など, admin/=運営画面）
public/         CSS・クライアント JS（viewer.js=3Dプレビュー）
scripts/        create-admin / reset-2fa / backup / backup-scheduler / restore / thumbnails / seed-dev
test/           受け入れ基準の結合テスト
```
