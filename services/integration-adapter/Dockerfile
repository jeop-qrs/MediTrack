FROM node:20-alpine
WORKDIR /app
COPY services/integration-adapter/package.json ./
RUN npm install --omit=dev
COPY shared ./shared
COPY services/integration-adapter/index.js ./index.js
ENV NODE_OPTIONS="--max-old-space-size=96"
CMD ["node", "index.js"]
