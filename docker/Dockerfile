FROM node:24.22.1-trixie-slim AS base
WORKDIR /app

# Build toolchain + CLI-install prereqs. curl is needed for the opencode
# installer; git + python3 + make + g++ are for native addon compiles.
RUN apt-get update \
  && apt-get upgrade -y \
  && apt-get install -y --no-install-recommends \
       python3 make g++ curl git ca-certificates unzip xz-utils \
  && rm -rf /var/lib/apt/lists/*

# --- CLI backends ---
# Install each vendor CLI globally so the backends can spawn them. Users
# still need to run the `*/login` flow inside the container once per
# subscription — see deploy/runbook.md.

# Claude Code (npm package)
RUN npm install -g @anthropic-ai/claude-code@latest

# OpenAI Codex
RUN npm install -g @openai/codex@latest

# opencode (official installer writes to ~/.opencode/bin). Copy the
# binary to /usr/local/bin so it survives the /root/.opencode volume
# mount the runtime layers in (the installer's bin dir otherwise
# gets shadowed by the empty host mount on first boot).
RUN curl -fsSL https://opencode.ai/install | bash \
  && cp /root/.opencode/bin/opencode /usr/local/bin/opencode \
  && chmod +x /usr/local/bin/opencode

# Moonshot's official Kimi CLI — distributed as a uv-installed Python
# tool (`uv tool install kimi-cli`). The installer drops uv at
# ~/.local/bin/uv but PATH doesn't pick that up during the RUN shell,
# so we do it in two steps: install uv explicitly, then run uv tool
# install with an absolute path. Symlink both into /usr/local/bin so
# they're on PATH at runtime AND survive the /root/.kimi volume mount
# (which only covers auth state).
COPY scripts/install-harness.sh scripts/python-security-overrides.txt /usr/local/share/cli-bridge/
RUN sh /usr/local/share/cli-bridge/install-harness.sh kimi

# --- App install ---
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY tests/runtime-consumer/package.json tests/runtime-consumer/
RUN corepack enable && corepack prepare pnpm@12.6.0 --activate \
  && pnpm install --frozen-lockfile --prod=false
COPY . .
RUN pnpm typecheck

# Native addons are built; keep only the runtime libraries in the serving image.
RUN apt-get purge -y --auto-remove make g++

ENV BRIDGE_HOST=0.0.0.0
ENV BRIDGE_PORT=3344
ENV BRIDGE_DATA_DIR=/data

# Run as the image's unprivileged `node` user (uid 1000). Claude Code refuses
# --dangerously-skip-permissions as root, and an agent with a shell should not
# hold root in the container anyway. Pre-created dirs give fresh named volumes
# the right owner; volumes created by an earlier root image need a one-time
# `chown -R 1000:1000`.
# shortcut: the kimi harness stays installed under /root and is unusable for
# this user; move its uv tool dir to a shared prefix when kimi is needed here.
RUN mkdir -p /data /work /home/node/.claude /home/node/.codex \
       /home/node/.config/opencode /home/node/.opencode \
  && chown -R node:node /data /work /home/node
ENV HOME=/home/node
# Run tsx directly so startup needs no corepack/pnpm download as this user;
# node_modules/.bin first keeps the lockfile-pinned codex ahead of the global one.
ENV PATH=/app/node_modules/.bin:$PATH
USER node

VOLUME /data
# OAuth / session state for each CLI, mounted read-write by the host so
# `claude /login` etc. done on the host propagate into the container and
# survive recreates.
VOLUME /home/node/.claude
VOLUME /home/node/.codex
VOLUME /home/node/.config/opencode
VOLUME /home/node/.opencode

EXPOSE 3344
CMD ["tsx", "src/server.ts"]
