#!/bin/sh
# コンテナの起動時に実行する。Fly.io などのディスクは root の持ち物として付くため、
# データの保存先を node ユーザーが書けるようにしてから、権限を落として本体を動かす。
set -e
if [ "$(id -u)" = "0" ]; then
  for dir in /app/data /app/backups; do
    mkdir -p "$dir"
    if [ "$(stat -c %U "$dir")" != "node" ]; then chown -R node:node "$dir"; fi
  done
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi
exec "$@"
