# syntax=docker/dockerfile:1

# --- Asset build stage (Node, build-time only) ---
# Builds every frontend asset workspace under web/ into internal/api/assets,
# which go:embed serves. It runs the same scripts/build-assets.sh that
# `make assets` uses and discovers workspaces automatically, so adding a new
# asset never means editing this Dockerfile. The output is not committed to git;
# it is produced fresh on every image build. The runtime image carries only
# the built bytes from this stage; Node is not needed by the native Pi sidecar.
FROM node:22-bookworm-slim AS assets

# python3 + fonttools/brotli for the Phosphor subset step (web/icons/build.mjs)
# (av-diue: the icon font ships subset to the classes the repo uses) and the
# Fraunces instancing step (web/fonts/build.mjs, Exh-wjqh).
RUN apt-get update \
	&& apt-get install -y --no-install-recommends python3 python3-fonttools python3-brotli \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY web/ ./web/
COPY scripts/ ./scripts/
COPY internal/api/logo*.svg ./internal/api/

RUN sh scripts/build-assets.sh

# --- Go build stage ---
FROM golang:1.25-bookworm AS builder

WORKDIR /app

# Copy dependency manifests first for layer caching
COPY go.mod go.sum ./
RUN go mod download

# Copy source
COPY . .

# Overlay the freshly built (un-committed) frontend assets so go:embed finds
# them at compile time. Without these, the //go:embed assets pattern fails the
# build — the assets are never served stale.
COPY --from=assets /app/internal/api/assets/ ./internal/api/assets/

# Build every entrypoint from the same source revision. The optional MCP service
# starts with plain jigsmith-mcp; the core server carries no MCP transport.
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /bin/server ./cmd/server
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /bin/jigsmith-mcp ./cmd/jigsmith-mcp
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /bin/jigsmith-agent-worker ./cmd/jigsmith-agent-worker

# --- Native Pi download stage ---
# scripts/install-pi-bolt.sh pins the release and its hashes, and installs the
# same one for local servers and tests. Jigsmith loads its unchanged TypeScript
# extensions at runtime.
FROM debian:bookworm-slim AS pi-bolt

RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
	&& rm -rf /var/lib/apt/lists/*

COPY scripts/install-pi-bolt.sh /tmp/install-pi-bolt.sh
RUN sh /tmp/install-pi-bolt.sh --to /opt/pi-bolt

# --- Runtime stage ---
# The server is static Go; Pi Bolt supplies the native agent plus its adjacent
# assets, native helpers and license notices. A glibc userland is required, but
# Node, npm and the download tools stay in the build stages.
FROM debian:bookworm-slim AS runtime

RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

COPY --from=pi-bolt /opt/pi-bolt/ /opt/pi-bolt/

# Keep the server's default PI_BIN=pi and expose the upstream name for source
# installs and diagnostics. Do not run self-update inside a pinned image.
RUN ln -s /opt/pi-bolt/pi /usr/local/bin/pi \
	&& ln -s /opt/pi-bolt/pi /usr/local/bin/pi-bolt \
	&& pi --version

COPY --from=builder /bin/server /server
COPY --from=builder /bin/jigsmith-mcp /jigsmith-mcp
COPY --from=builder /bin/jigsmith-agent-worker /jigsmith-agent-worker
# Deployments from before the rename start the MCP service by its old name.
RUN ln -s /jigsmith-mcp /exhibit-mcp

# --- Agent worker image (docs/deployment.md §4.4) ---
# The same files, started as a worker. Build it with --target agent-worker.
FROM runtime AS agent-worker

EXPOSE 8092

ENTRYPOINT ["/jigsmith-agent-worker"]

# --- Server image: the default target, so it stays last ---
FROM runtime

# Data volume for SQLite and blob storage
VOLUME ["/data"]

ENV DATA_DIR=/data
ENV ADDR=:8080
ENV RENDER_ADDR=:8081

EXPOSE 8080 8081 8090

ENTRYPOINT ["/server"]
