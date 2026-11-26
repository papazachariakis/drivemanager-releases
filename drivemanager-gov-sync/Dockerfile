FROM mcr.microsoft.com/playwright:v1.49.1-jammy

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY src ./src
COPY ha-entrypoint.mjs ./ha-entrypoint.mjs

ENV GOV_SYNC_DATA_DIR=/data
ENV HEADLESS=true
ENV STORAGE_STATE_PATH=/data/gov-storage.json

CMD ["node", "ha-entrypoint.mjs"]
