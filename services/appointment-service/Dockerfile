FROM node:20-alpine
WORKDIR /app
COPY services/appointment-service/package.json ./
RUN npm install --omit=dev
COPY shared ./shared
COPY services/appointment-service/index.js ./index.js
ENV NODE_OPTIONS="--max-old-space-size=128"
EXPOSE 3002
CMD ["node", "index.js"]
