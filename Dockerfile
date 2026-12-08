# monapablock: one image, two processes (`index` and `serve`).
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    MB_DATA_DIR=/data \
    MB_HOST=0.0.0.0

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY db ./db
COPY ui ./ui

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]

ENTRYPOINT ["node", "src/cli.ts"]
CMD ["serve"]
