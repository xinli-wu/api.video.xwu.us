FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /usr/src/app

RUN apk add --no-cache yt-dlp
RUN corepack enable

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod

COPY src ./src

RUN chown -R node /usr/src/app
USER node
EXPOSE 4000
CMD ["node", "src/index.ts"]
