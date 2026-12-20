# monapablock: one image for the three processes (`index`, `addrindex`, `serve`).
# See compose.yaml and docs/DEPLOY.md.
FROM node:24-bookworm-slim

LABEL org.opencontainers.image.source="https://github.com/namuyan/monapablock" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    MB_DATA_DIR=/data \
    MB_HOST=0.0.0.0

WORKDIR /app
COPY package.json package-lock.json ./
# better-sqlite3 and sharp ship prebuilt binaries, but npm still runs `node-gyp rebuild` for
# better-sqlite3 because it has a binding.gyp (the slim image has no Python or compiler).
# No dependency needs an install script, so skip them and check that both load.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force \
 && node -e "new (require('better-sqlite3'))(':memory:').close(); require('sharp')"
COPY src ./src
COPY db ./db
COPY ui ./ui
COPY share ./share

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 4130

ENTRYPOINT ["node", "src/cli.ts"]
CMD ["serve"]
