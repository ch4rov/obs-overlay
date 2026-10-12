FROM node:20-alpine

WORKDIR /app

RUN apk add --no-cache ffmpeg

COPY package.json ./
RUN npm install --omit=dev

COPY server ./server
COPY public ./public

# data dir (db.json + uploads) is provided via a mounted volume
RUN mkdir -p /app/data/uploads

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

CMD ["node", "server/index.js"]
