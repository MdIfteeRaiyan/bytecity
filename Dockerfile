# Night Watch: single process, single writer, SQLite on a mounted persistent volume.
FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
# The host must mount a persistent volume at /data and set DB_PATH=/data/nightwatch.db. The server refuses to start without DB_PATH.
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
CMD ["node", "src/server.js"]
