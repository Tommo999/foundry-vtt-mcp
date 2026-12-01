FROM mcr.microsoft.com/playwright:v1.65.1-noble
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN npm install --global pnpm@11.25.0 && pnpm install --prod --frozen-lockfile
COPY service/ ./service/
COPY module/image-format.mjs ./module/image-format.mjs
CMD ["node", "service/server.ts"]
