# RelayPost — production image.
#
# The app runs TypeScript directly via tsx (there is no compile step —
# `npm start` does the same), so the image ships the sources plus the
# production dependency tree. Two stages keep npm's cache and build
# tooling out of the final image.

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm install --no-save tsx@4.23.16

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

# Copy only what the runtime needs: dependencies, sources, examples
# (the demo receiver runs from examples/receiver.ts).
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY examples ./examples

# SQLite lives on a volume so deliveries survive container restarts.
# The image runs as the unprivileged `node` user that ships with the
# official Node images — never as root.
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
ENV RELAYPOST_DB=/data/relaypost.db

USER node
EXPOSE 3000

# /health is the one unauthenticated route (see src/app.ts), which makes
# it safe to poll from the orchestrator.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["npx", "tsx", "src/index.ts"]
