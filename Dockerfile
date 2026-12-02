FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY public ./public
COPY data/seed.json ./data/seed.json
ENV PORT=8080 PERSIST=0 NODE_ENV=production
EXPOSE 8080
CMD ["node", "server/index.js"]
