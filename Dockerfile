FROM node:22.23.2-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY public ./public
COPY migrations ./migrations
COPY data/catalog/it4-items.json ./data/catalog/it4-items.json
RUN npm run build && npm prune --omit=dev

FROM node:22.23.2-bookworm-slim AS runtime

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    STORAGE_ROOT=/var/lib/planvision \
    CATALOG_PATH=/app/data/catalog/it4-items.json \
    PYTHON_BINARY=/opt/planvision-venv/bin/python

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends \
      ca-certificates \
      libgl1 \
      libgomp1 \
      poppler-utils \
      python3 \
      python3-venv \
      tesseract-ocr \
      tesseract-ocr-por \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 planvision \
    && useradd --system --uid 10001 --gid planvision --home-dir /var/lib/planvision --no-create-home planvision \
    && mkdir -p /var/lib/planvision \
    && chown planvision:planvision /var/lib/planvision

WORKDIR /app

COPY --from=build --chown=planvision:planvision /app/node_modules ./node_modules
COPY --from=build --chown=planvision:planvision /app/dist ./dist
COPY --from=build --chown=planvision:planvision /app/public ./public
COPY --from=build --chown=planvision:planvision /app/migrations ./migrations
COPY --from=build --chown=planvision:planvision /app/data/catalog/it4-items.json ./data/catalog/it4-items.json
COPY --chown=planvision:planvision python_worker/planvision_pdf.py ./python_worker/planvision_pdf.py
COPY --chown=planvision:planvision python_worker/symbol_embeddings.py ./python_worker/symbol_embeddings.py
COPY --chown=planvision:planvision python_worker/vector_legend_match.py ./python_worker/vector_legend_match.py
COPY --chown=planvision:planvision python_worker/requirements.txt ./python_worker/requirements.txt

RUN python3 -m venv /opt/planvision-venv \
    && /opt/planvision-venv/bin/pip install --no-cache-dir --require-hashes -r python_worker/requirements.txt \
    && chown -R root:root /opt/planvision-venv

USER planvision:planvision
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/readyz').then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/src/runtime/server.js"]
