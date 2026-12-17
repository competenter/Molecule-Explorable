FROM node:24-bookworm-slim
ENV NODE_ENV=production PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 HOST=0.0.0.0 MOLECULE_API_PORT=8765 MOLECULE_DATA_DIR=/var/data/molecules
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv python3-pip ca-certificates && rm -rf /var/lib/apt/lists/* && python3 -m venv /app/.venv-molecule-verified
COPY requirements.txt pyproject.toml ./
RUN /app/.venv-molecule-verified/bin/python -m pip install --no-cache-dir -r requirements.txt
COPY web/package.json web/package-lock.json ./web/
RUN npm ci --prefix web --omit=dev
COPY src ./src
COPY migrations ./migrations
COPY web ./web
ENV PYTHONPATH=/app/src
EXPOSE 10000
CMD ["node", "web/server.mjs"]
