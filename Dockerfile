FROM node:22-slim

WORKDIR /app

# Create persistent data directory owned by non-root node user
RUN mkdir -p /data && chown -R node:node /data /app

COPY --chown=node:node package.json index.html styles.css mobile.css pms-core.js pms-client.js app.js mobile.js manifest.json sw.js logo.jpg icon-192.png icon-512.png ./
COPY --chown=node:node server ./server
COPY --chown=node:node scripts ./scripts

USER node

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    PMS_DB_PATH=/data/hotel-pms.sqlite \
    PMS_SEED_ON_EMPTY=false \
    PMS_AUTH_REQUIRED=true

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/index.js"]
