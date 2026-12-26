FROM node:22-slim
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY scripts ./scripts
ENV NODE_ENV=production DB_PATH=/data/payments.db
EXPOSE 3000
# Mount a persistent volume at /data.
CMD ["node", "--disable-warning=ExperimentalWarning", "src/index.js"]
