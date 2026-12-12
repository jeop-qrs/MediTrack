FROM node:20-alpine
WORKDIR /app
COPY services/notification-service/package.json ./
RUN npm install --omit=dev
COPY services/notification-service/index.js ./index.js
ENV NODE_OPTIONS="--max-old-space-size=96"
EXPOSE 3003
CMD ["node", "index.js"]
