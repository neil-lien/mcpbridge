# syntax=docker/dockerfile:1
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY examples ./examples
COPY package.json ./
# Bind to 0.0.0.0 so the container is reachable from outside.
ENV HOST=0.0.0.0 PORT=3000
# A demo spec is baked in so the image runs with zero configuration; override
# SPEC_URL to serve your own API.
ENV SPEC_URL=examples/open-meteo.json
EXPOSE 3000
USER node
# BASE_URL is optional: Render/Fly/Railway/HF Spaces public URLs are detected.
CMD ["node", "dist/cli.js", "serve"]
