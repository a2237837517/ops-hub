FROM node:20-alpine AS web-build

WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:20-alpine

WORKDIR /app
ENV NODE_ENV=production

RUN apk add --no-cache zip unzip tar gzip

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY index.js config.example.json ./
COPY src ./src
COPY public ./public
COPY --from=web-build /web/dist ./web/dist

RUN mkdir -p /app/data

EXPOSE 7100
CMD ["node", "index.js", "serve"]
