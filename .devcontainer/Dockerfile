# Base image matches what devcontainer.json previously referenced directly.
FROM mcr.microsoft.com/devcontainers/javascript-node:5-26-trixie

# Install the Orca server (server-only Linux release: orcad runtime + orca-ide CLI).
# See https://github.com/stablyai/orca/releases — needs no desktop packages,
# requires glibc >= 2.28 (trixie ships 2.41). Expose the CLI as `orca-ide` on PATH.
# TARGETARCH is set by BuildKit (amd64/arm64); fall back to uname -m otherwise.
#
# Cache behaviour: Docker caches layers by instruction text, so a plain
# `curl releases/latest/download` RUN would only fetch "latest" ONCE and every
# later rebuild would reuse the stale cached layer. The small ADD below is
# re-validated against the remote file (ETag/Last-Modified) on EVERY build:
# when a new release ships, the sums file's content changes, this layer's
# cache busts, and the RUN re-executes with the fresh tarball. Pinning
# ORCA_VERSION makes the ARG value part of the cache key instead.
ARG TARGETARCH
ARG ORCA_VERSION=latest
ADD https://github.com/stablyai/orca/releases/latest/download/orca-server-sha256sums.txt /tmp/orca-server-sha256sums.txt
RUN set -eux; \
    arch="${TARGETARCH:-$(uname -m)}"; \
    case "$arch" in \
        amd64|x86_64)  arch=x64 ;; \
        arm64|aarch64) arch=arm64 ;; \
        *) echo "unsupported arch: $arch" >&2; exit 1 ;; \
    esac; \
    if [ "$ORCA_VERSION" = "latest" ]; then \
        base=https://github.com/stablyai/orca/releases/latest/download; \
    else \
        base="https://github.com/stablyai/orca/releases/download/$ORCA_VERSION"; \
        curl -fsSLo /tmp/orca-server-sha256sums.txt "$base/orca-server-sha256sums.txt"; \
    fi; \
    cd /tmp; \
    curl -fsSLO "$base/orca-server-linux-$arch.tar.gz"; \
    sha256sum --check --ignore-missing orca-server-sha256sums.txt; \
    mkdir -p /opt/orca-server; \
    tar -xzf "orca-server-linux-$arch.tar.gz" -C /opt/orca-server --strip-components=1; \
    ln -sf /opt/orca-server/bin/orca-ide /usr/local/bin/orca-ide; \
    rm -f "orca-server-linux-$arch.tar.gz" orca-server-sha256sums.txt

# Install the GitHub CLI (gh) from the official apt repository, plus tmux,
# plus gum and glow (Charm) and fzf for the proj TUI in tools/proj.
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
        -o /usr/share/keyrings/githubcli-archive-keyring.gpg; \
    chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg; \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
        > /etc/apt/sources.list.d/github-cli.list; \
    curl -fsSL https://repo.charm.sh/apt/gpg.key \
        | gpg --dearmor -o /etc/apt/keyrings/charm.gpg; \
    echo "deb [signed-by=/etc/apt/keyrings/charm.gpg] https://repo.charm.sh/apt/ * *" \
        > /etc/apt/sources.list.d/charm.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends gh tmux gum glow fzf qrencode; \
    rm -rf /var/lib/apt/lists/*

# Tailscale: mesh VPN client for reaching devcontainer services from remote
# devices (e.g. iPhone on cellular) without opening ports or rented infra.
# Runs in userspace-networking mode at container start (start-tailscaled.sh).
RUN curl -fsSL https://pkgs.tailscale.com/stable/debian/trixie.noarmor.gpg \
		-o /usr/share/keyrings/tailscale-archive-keyring.gpg; \
	curl -fsSL https://pkgs.tailscale.com/stable/debian/trixie.tailscale-keyring.list \
		-o /etc/apt/sources.list.d/tailscale.list; \
	apt-get update; \
	apt-get install -y --no-install-recommends tailscale; \
	rm -rf /var/lib/apt/lists/*

# Install the Pi coding agent CLI (https://pi.dev) for the `node` user.
# Requires Node.js >= 22.19, which the base image provides. Installed in the
# image instead of postCreateCommand so it runs once at build time. Note:
# devcontainer.json mounts the orca-pi-home volume over /home/node/.pi, which
# shadows this directory at runtime — a fresh volume is seeded from these
# contents, but an existing volume keeps its own Pi; re-run the installer
# inside the container to update it.
USER node
RUN curl -fsSL https://pi.dev/install.sh | sh
# Antigravity CLI (agy): single self-updating binary at ~/.local/bin/agy.
# Needs glibc >= 2.28 / glibcxx >= 3.4.25 (trixie satisfies both).
RUN curl -fsSL https://antigravity.google/cli/install.sh | bash
# Standalone Oxlint anti-slop AST linter (pinned stable release, zero repo runtime deps).
ARG OXLINT_VERSION=1.97.0
RUN npm install -g --no-audit --no-fund "oxlint@${OXLINT_VERSION}" && \
    npm cache clean --force
USER root
# Put pi on PATH for all shells (the installer only drops it under ~/.pi).
# The symlink target resolves through the orca-pi-home volume at runtime.
RUN ln -sf /home/node/.pi/agent/bin/pi /usr/local/bin/pi
# agy lives in ~/.local/bin (covered by the home volume); symlink so it is on
# PATH even in shells whose PATH lacks ~/.local/bin.
RUN ln -sf /home/node/.local/bin/agy /usr/local/bin/agy
# Ensure oxlint is on /usr/local/bin even in minimal-PATH non-interactive shells.
RUN oxlint_bin="$(npm prefix -g)/bin/oxlint" && \
    test -x "$oxlint_bin" && \
    ln -sf "$oxlint_bin" /usr/local/bin/oxlint && \
    /usr/local/bin/oxlint --version

# Put the proj TUI (tools/proj in this repo), kb tool (tools/kb), and quota CLI (tools/quota) on PATH;
# targets resolve once the workspace is mounted into the container.
RUN ln -sf /workspaces/orca/tools/proj/proj /usr/local/bin/proj && \
    ln -sf /workspaces/orca/tools/kb/kb /usr/local/bin/kb && \
    ln -sf /workspaces/orca/tools/quota/quota /usr/local/bin/quota

# To run the server once the container is up, e.g.:
#   orca-ide serve --pairing-address <tailscale-ip-or-hostname>
# To pin a release instead of tracking latest, replace `latest/download` above
# with `download/v<version>`.
