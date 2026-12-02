#!/bin/sh
# Oracle Cloud（Always Free）の Ubuntu サーバーに EmpathyWorld3D を用意するスクリプト。
# サーバーに SSH で入って、次のように実行する（README「デモ公開（Oracle Cloud・無料）」参照）:
#   curl -fsSL https://raw.githubusercontent.com/sodustry/FreeWorld3D-/main/scripts/oracle-setup.sh -o setup.sh
#   less setup.sh        # 中身を確認してから
#   sudo sh setup.sh
#
# やること:
#   1. Docker を入れる
#   2. サーバー内のファイアウォールで 80 / 443 番を開ける（Oracle の Ubuntu は初期状態で閉じている）
#   3. プログラムを /opt/empathyworld3d に取ってくる
#   4. 設定ファイル .env のひな形を作り、暗号化キーを自動で作る
# 公開（docker compose up）は .env を編集してから手で行う。
set -eu
export DEBIAN_FRONTEND=noninteractive

APP_DIR=/opt/empathyworld3d
REPO=https://github.com/sodustry/FreeWorld3D-.git

if [ "$(id -u)" != "0" ]; then
  echo "sudo を付けて実行してください: sudo sh setup.sh" >&2
  exit 1
fi

echo "== 1. Docker を入れます"
if ! command -v docker >/dev/null 2>&1; then
  apt-get update
  apt-get install -y ca-certificates curl git iptables-persistent
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
else
  echo "  Docker は入っています"
  apt-get install -y git iptables-persistent
fi
systemctl enable --now docker
# SSH でログインしている一般ユーザーも docker を使えるようにする
if [ -n "${SUDO_USER:-}" ]; then usermod -aG docker "$SUDO_USER"; fi

echo "== 2. 80 / 443 番を開けます（サーバー内のファイアウォール）"
for rule in "-p tcp --dport 80" "-p tcp --dport 443" "-p udp --dport 443"; do
  # shellcheck disable=SC2086
  if ! iptables -C INPUT -m state --state NEW $rule -j ACCEPT 2>/dev/null; then
    # Oracle の Ubuntu は最後に「すべて拒否」のルールがあるので、その前（先頭寄り）に入れる
    # shellcheck disable=SC2086
    iptables -I INPUT 5 -m state --state NEW $rule -j ACCEPT
  fi
done
netfilter-persistent save

echo "== 3. プログラムを取ってきます: $APP_DIR"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" pull --ff-only
else
  git clone "$REPO" "$APP_DIR"
fi

echo "== 4. 設定ファイル .env を用意します"
cd "$APP_DIR"
if [ ! -f .env ]; then
  cp .env.example .env
  KEY=$(openssl rand -hex 32)
  sed -i "s/^DB_ENCRYPTION_KEY=.*/DB_ENCRYPTION_KEY=${KEY}/" .env
  # ドメインを買わずに試す場合は、IP アドレスから作れる無料の名前（sslip.io）を使う
  IP=$(curl -fsS https://api.ipify.org || true)
  if [ -n "$IP" ]; then
    sed -i "s/^DOMAIN=.*/DOMAIN=$(echo "$IP" | tr . -).sslip.io/" .env
  fi
  printf '\n# デモ公開（β版）の案内を出す。正式公開で 0 に\nDEMO_MODE=1\n' >> .env
  chmod 600 .env
  echo
  echo "  .env を作りました。暗号化キー（DB_ENCRYPTION_KEY）は自動で作成済みです。"
  echo "  !!! このキーを必ずパスワード管理アプリなどに控えてください（なくすとデータを読めなくなります）:"
  echo "      $KEY"
else
  echo "  .env はすでにあります（そのまま使います）"
fi

cat <<EOF

== 準備ができました。次の作業を行ってください ==
1. 設定を書き込む:  nano $APP_DIR/.env
   - DOMAIN … 独自ドメインがなければ、自動で入れた xx-xx-xx-xx.sslip.io のままで試せます
   - ACME_EMAIL … 証明書の通知を受け取るメールアドレス
   - SMTP_* と MAIL_FROM … メール送信サービス（Resend など）の設定
   - BACKUP_S3_* … バックアップの保管先（Cloudflare R2 など）
2. 公開する:        cd $APP_DIR && sudo docker compose up -d --build
3. 運営者を作る:    sudo docker compose exec -u node app node scripts/create-admin.js <メールアドレス> 運営
4. ブラウザーで https://<DOMAIN> を開く
EOF
