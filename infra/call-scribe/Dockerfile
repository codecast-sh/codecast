# Build from the repo root so the worker uses the same speech boundaries as web.
FROM node:22.22.3-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app/infra/call-scribe
COPY infra/call-scribe/package.json ./
RUN npm install --omit=dev
COPY packages/shared/contracts/asrEndpointer.ts /app/packages/shared/contracts/
COPY infra/call-scribe/*.mjs ./
ENV NODE_ENV=production
CMD ["node", "worker.mjs"]
