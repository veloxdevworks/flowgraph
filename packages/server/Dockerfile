# ARM64 image for ECS/Fargate and Amazon Bedrock AgentCore Runtime.
# Build: docker build --platform linux/arm64 -t flowgraph-server -f packages/server/Dockerfile .
# Run:   docker run --rm -p 8080:8080 -e FLOWGRAPH_AUTH_TOKEN=dev flowgraph-server
#        (single-user dev; a shared server sets FLOWGRAPH_OIDC_ISSUER and FLOWGRAPH_OIDC_AUDIENCE,
#        see packages/server/README.md#auth)

FROM node:22-bookworm-slim AS build
WORKDIR /src

# Monorepo context: build from repo root
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml turbo.json tsconfig.base.json ./
COPY packages ./packages

RUN corepack enable && pnpm install --frozen-lockfile
RUN pnpm --filter @flowgraph/server... build

# LangChain vendor SDKs for Bedrock / OpenAI / etc., and the sqlite backend
# (FLOWGRAPH_MEMORY_BACKEND=sqlite). Not `|| true`: an image that silently
# ships without @langchain/aws cannot run Bedrock graphs.
WORKDIR /src/packages/server
RUN pnpm add --save-prod \
  @langchain/aws@^1.0.0 \
  @langchain/openai@^1.0.0 \
  @langchain/anthropic@^1.0.0 \
  @langchain/google-genai@^1.0.0 \
  @langchain/ollama@^1.0.0 \
  @langchain/xai@^1.0.0 \
  "@flowgraph/checkpoint-sqlite@workspace:*"

# The runtime needs only the server's production dependencies: reinstall those
# alone, at the versions just locked, instead of shipping the whole workspace.
# Some packages have @flowgraph/* and langgraph peers, which a production
# install does not link, so link those where every package finds them.
WORKDIR /src
RUN rm -rf node_modules packages/*/node_modules \
  && pnpm install --prod --frozen-lockfile --filter "@flowgraph/server..." \
  && mkdir -p node_modules/@flowgraph node_modules/@langchain \
  && for p in packages/*/; do ln -sfn "../../$p" "node_modules/@flowgraph/$(basename "$p")"; done \
  && ln -sfn ../../packages/server/node_modules/@langchain/langgraph node_modules/@langchain/langgraph \
  && rm -rf packages/*/src

FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production \
    FLOWGRAPH_HOST=0.0.0.0 \
    FLOWGRAPH_PORT=8080 \
    FLOWGRAPH_GRAPH_STORE=/data/graphs

RUN mkdir -p /data/graphs

# Keep the workspace layout: @flowgraph/* and the vendor SDKs resolve through
# pnpm's relative symlinks in packages/*/node_modules into /app/node_modules/.pnpm,
# so the server must run from /app/packages/server (NODE_PATH does not apply to
# ES module imports).
COPY --from=build /src/node_modules /app/node_modules
COPY --from=build /src/packages /app/packages
WORKDIR /app/packages/server

# Fail the build, not the deploy, when the slimmed install misses a package.
RUN node -e "Promise.all(['./dist/index.js', '@flowgraph/checkpoint-sqlite', '@langchain/aws', '@langchain/openai', '@langchain/anthropic', '@langchain/google-genai', '@langchain/ollama', '@langchain/xai'].map((m) => import(m))).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); })"

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/ping').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/bin.js"]
