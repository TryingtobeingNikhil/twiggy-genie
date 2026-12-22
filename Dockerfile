FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates unzip \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY scripts/fetch-dataset.js scripts/
RUN npm run dataset

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DATABASE_PATH=/app/runtime/twiggy.sqlite
COPY --from=build /app/node_modules node_modules
COPY --from=build --chown=node:node /app/twiggy_genie_v1 twiggy_genie_v1
COPY src src
COPY public public
COPY package.json package.json
RUN mkdir /app/runtime && chown node:node /app/runtime
USER node
EXPOSE 3000
CMD ["node", "src/index.js"]
