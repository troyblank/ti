# syntax=docker/dockerfile:1

# ---- Dependencies -----------------------------------------------------------
FROM node:24-alpine AS deps

WORKDIR /app

COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile --production

# Yarn 1 installs every libc build of the canvas module and both Tesseract language sets. Alpine only
# uses the musl build, and OCR only reads the small model (4.0.0_best_int), so drop the rest (about 45MB).
RUN rm -rf node_modules/@napi-rs/canvas-linux-*-gnu node_modules/@tesseract.js-data/eng/4.0.0

# ---- Runtime ----------------------------------------------------------------
FROM node:24-alpine

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV DATA_DIR=/app/data

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src

# The compose file mounts the host data folder here. Create it so a container
# started without that mount can still boot; a mount replaces this directory.
RUN mkdir -p /app/data && chown node:node /app/data

# Node 24 strips TypeScript types natively, so no build step is required.
# Run as the non-root user that ships with the official image.
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
	CMD wget -qO- "http://127.0.0.1:${PORT}/health" || exit 1

CMD ["node", "./src/serve.ts"]
