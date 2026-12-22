FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /srv/telemetry
COPY app/package.json app/package-lock.json ./app/
RUN npm ci --prefix app --omit=dev --ignore-scripts --no-audit --no-fund \
    && mkdir /data && chown node:node /data
COPY index.mjs policy.mjs ./
COPY app/config.mjs app/cost.mjs app/queue.mjs app/remote.mjs app/review.mjs app/server.mjs app/worker.mjs ./app/
USER node
ENV TELEMETRY_DB=/data/telemetry.sqlite
EXPOSE 8080
CMD ["node", "app/server.mjs"]
