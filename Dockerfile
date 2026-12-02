# ---- ビルド用: 暗号化 SQLite（ネイティブモジュール）のコンパイルに必要な道具を入れる ----
FROM node:24-slim AS deps
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---- 実行用: ビルド道具を含まない軽いイメージ ----
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY src ./src
COPY views ./views
COPY public ./public
COPY scripts ./scripts
RUN mkdir -p /app/data /app/backups && chown -R node:node /app/data /app/backups && chmod +x /app/scripts/docker-entrypoint.sh
# 起動時に保存先の持ち主を直してから、node ユーザーに権限を落として動かす（scripts/docker-entrypoint.sh）
ENTRYPOINT ["/app/scripts/docker-entrypoint.sh"]
EXPOSE 3000
HEALTHCHECK CMD node -e "fetch('http://localhost:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]
