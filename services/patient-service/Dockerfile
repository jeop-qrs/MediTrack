FROM node:20-alpine
WORKDIR /app
COPY services/patient-service/package.json ./
RUN npm install --omit=dev
COPY shared ./shared
COPY services/patient-service/index.js ./index.js
ENV NODE_OPTIONS="--max-old-space-size=96"
EXPOSE 3001
CMD ["node", "index.js"]
