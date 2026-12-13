# Forge sandbox image, built on a plain Ubuntu base for the microsandbox (msb)
# runtime. msb boots this image as a microVM with its own kernel and runs its
# own `agentd` as PID 1, so the image's ENTRYPOINT/CMD are never executed.
# Docker Engine therefore runs natively inside the microVM; since nothing runs
# an entrypoint at boot, `forge-dockerd-start` (installed below) is the way to
# bring the daemon up.
FROM ubuntu:24.04

# Create the runtime user explicitly: the plain Ubuntu base ships a default
# `ubuntu` user holding uid/gid 1000, which is removed so the `agent` user
# (uid/gid 1000, home /home/agent) replaces it, matching the built-in user the
# Docker template used to provide. System-level installs below run as root; the
# final USER directive returns to `agent` so `msb exec` commands run
# unprivileged. The sandbox manager does not pass `-u` to `msb exec`.
USER root
RUN userdel -r ubuntu 2>/dev/null || true; groupdel ubuntu 2>/dev/null || true; \
    useradd --create-home --shell /bin/bash --uid 1000 --user-group agent

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    curl \
    git \
    git-lfs \
    jq \
    python3 \
    python3-venv \
    ripgrep \
    rsync \
    sqlite3 \
    unzip \
    && rm -rf /var/lib/apt/lists/*

# Guarantee passwordless root elevation for the `agent` user so system-wide
# package installs (apt, gem, npm -g, pip) work inside sandbox loops. `msb exec`
# commands stay unprivileged as `agent`; installs use an explicit `sudo` prefix.
RUN apt-get update && apt-get install -y --no-install-recommends sudo \
    && echo 'agent ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/forge-agent \
    && chmod 0440 /etc/sudoers.d/forge-agent \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL https://deb.nodesource.com/setup_current.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# pnpm installed globally at build time so the container never downloads a package
# manager at runtime. Node stopped shipping corepack in v25, so npm is the install
# path; the resulting /usr/local tree is readable by an arbitrary host UID.
#
# Pinned exactly instead of @latest: pnpm 12 removed the --global-bin-dir flag the
# global CLI installs below rely on, so a floating tag silently breaks the image build
# the moment the next major lands. An exact pin keeps the build reproducible; the
# flag is guaranteed for the whole 11.x line.
RUN npm install -g pnpm@11.28.11

# bun installed to a world-accessible location. The default installer targets
# /root/.bun, which is unreadable (mode 0700) when the container runs as a
# non-root user.
ENV BUN_INSTALL=/opt/bun
RUN curl -fsSL https://bun.sh/install | bash \
    && ln -sf /opt/bun/bin/bun /usr/local/bin/bun \
    && ln -sf /opt/bun/bin/bun /usr/local/bin/bunx \
    && chmod -R a+rX /opt/bun

# uv installed to a world-accessible location for the same reason as bun.
ENV UV_INSTALL_DIR=/usr/local/bin
RUN curl -fsSL https://astral.sh/uv/install.sh | bash \
    && chmod a+rx /usr/local/bin/uv /usr/local/bin/uvx

# HOME and every tool cache/store are pinned to fixed paths so the layout is
# stable regardless of the executing UID. All of the caches below resolve under
# /opt/forge/cache, which Forge mounts as a dedicated sparse block device at
# create time (forge-<name>-cache-data), so unbounded package caches never fill
# the small root filesystem and nothing written to that path at build time
# survives to runtime. forge-cache-prune wipes its cache subtrees while
# preserving the installed toolchains and binary dirs (uv-python, uv-tools,
# uv-bin, cargo/bin, go/bin). The Rust toolchain ships in the image under
# /opt/forge/.rustup (see the Rust install below), so only its registry/git
# caches live on this disk.
#
# Both store-dir variables pin pnpm's content-addressable store to a
# container-internal path: pnpm 11 reads PNPM_CONFIG_STORE_DIR while pnpm 10
# ignores it and reads npm_config_store_dir instead. Projects pinned to pnpm 10
# would otherwise place the store on the project filesystem (the msb-mounted
# project directory, as a worktree-local .pnpm-store), which floods the host
# file watcher and is slow over the macOS bind mount. Because the store sits on
# a different filesystem than the mounted project, pnpm copies packages into
# node_modules instead of hard-linking, exactly as it already did against the
# virtiofs project mount.
ENV HOME=/opt/forge \
    XDG_CACHE_HOME=/opt/forge/cache \
    XDG_DATA_HOME=/opt/forge/.local/share \
    PNPM_HOME=/opt/forge/.local/share/pnpm \
    PATH=/opt/forge/.cargo/bin:/opt/forge/cache/cargo/bin:/opt/forge/cache/uv-bin:/opt/forge/.local/share/pnpm/bin:/opt/forge/.local/share/pnpm:$PATH \
    npm_config_cache=/opt/forge/cache/npm \
    npm_config_store_dir=/opt/forge/cache/pnpm/store \
    PNPM_CONFIG_STORE_DIR=/opt/forge/cache/pnpm/store \
    UV_PYTHON_INSTALL_DIR=/opt/forge/cache/uv-python \
    UV_TOOL_DIR=/opt/forge/cache/uv-tools \
    UV_TOOL_BIN_DIR=/opt/forge/cache/uv-bin \
    CARGO_HOME=/opt/forge/cache/cargo \
    RUSTUP_HOME=/opt/forge/.rustup \
    GOPATH=/opt/forge/cache/go
RUN mkdir -p /opt/forge/cache /opt/forge/.local/share/pnpm \
    && chmod -R 0777 /opt/forge

# Rust toolchain: rustup plus a stable cargo/rustc, with clippy and rustfmt.
# The toolchain ships in the image at RUSTUP_HOME=/opt/forge/.rustup, outside
# /opt/forge/cache, because the runtime cache-disk mount hides anything the build
# writes under that path. rustup puts its proxies (cargo, rustc, rustup, ...) in
# $CARGO_HOME/bin, so the build-time install uses a separate stable CARGO_HOME at
# /opt/forge/.cargo, which the PATH in the ENV block keeps on PATH. The runtime
# CARGO_HOME stays on the cache disk so cargo's unbounded registry/git caches
# land there and forge-cache-prune can reclaim them.
RUN CARGO_HOME=/opt/forge/.cargo RUSTUP_HOME=/opt/forge/.rustup \
      sh -c 'curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain stable' \
    && CARGO_HOME=/opt/forge/.cargo RUSTUP_HOME=/opt/forge/.rustup \
       /opt/forge/.cargo/bin/rustup component add clippy rustfmt \
    && chmod -R a+rX /opt/forge/.cargo /opt/forge/.rustup

# Playwright's Chromium browser and Chromium headless shell are installed
# globally with the same pnpm setup used by the rest of the sandbox image.
# The Chromium build is linked into /usr/local/bin so it is on PATH for
# arbitrary container UIDs.
#
# --store-dir is load-bearing and must NOT be dropped to inherit the ENV store.
# pnpm does not copy a globally installed package into PNPM_HOME: the global
# node_modules entry is a symlink chain into the store's links/ directory. A
# global installed against the cache-disk store therefore resolves to a dangling
# symlink at runtime, because the dedicated cache disk is mounted over that path
# and hides everything the build wrote there — the CLI then dies with
# "Cannot find module". Pinning the build-time store under /opt/forge/.local,
# which the image actually ships and no mount shadows, keeps every global CLI
# working; the ENV store keeps agent installs on the cache disk.
#
# PLAYWRIGHT_BROWSERS_PATH pins the browser under /opt/forge/.local for the same
# reason: the image ships Chromium at build time, but a browser under the default
# $XDG_CACHE_HOME/ms-playwright would be hidden by the mounted cache disk. It is
# Playwright's own Chromium build, not branded Google Chrome, because Google
# publishes no linux/arm64 Chrome build and the image must build on both
# architectures; `install --with-deps` pulls the runtime libraries Chromium needs.
# The installed executable is linked to /usr/local/bin/chromium. Chromium headless
# shell is the build Playwright launches for headless tests; Playwright's Chromium
# install ships it, and the image adds the headless-shell revision Playwright 1.63
# pins near the end of this file (matching the legacy ffmpeg revision below). Browser
# builds are revision-locked, so a project on another Playwright version still
# installs its own matching shell.
#
# The install then deletes whatever it cached under /opt/forge/cache, since that
# path is shadowed at runtime and those bytes would be unreachable weight on the
# small root filesystem. The trailing chmod re-asserts 0777 on the tree the image
# ships — PNPM_HOME and XDG_DATA_HOME under /opt/forge/.local — keeping it
# writable by any exec UID. The cache tree's runtime permissions are owned by the
# sandbox manager, which chowns and chmods the mounted cache disk at create time;
# no build step establishes them.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/forge/.local/share/ms-playwright
ARG PLAYWRIGHT_VERSION=1.65.2
ARG PLAYWRIGHT_LEGACY_FFMPEG_VERSION=1.63.0
RUN pnpm add -g playwright-core@${PLAYWRIGHT_VERSION} --global-bin-dir /usr/local/bin --store-dir /opt/forge/.local/share/pnpm/store \
    && playwright_root="$(readlink -f "$(find "$(pnpm root -g)" -maxdepth 4 -path '*/node_modules/playwright-core' -print -quit)")" \
    && node "$playwright_root/cli.js" install --with-deps chromium \
    && pnpm dlx "playwright-core@${PLAYWRIGHT_LEGACY_FFMPEG_VERSION}" install ffmpeg \
    && ln -s "$(node --input-type=module -e "import { chromium } from 'file://$playwright_root/index.mjs'; console.log(chromium.executablePath())")" /usr/local/bin/chromium \
    && rm -rf /opt/forge/cache/* /opt/forge/cache/.[!.]* /opt/forge/cache/..?* \
    && chmod -R 0777 /opt/forge

# Ghidra 12.2 plus a 64-bit JDK 25, for REA's native-analysis provider
# (`rea function ... --provider ghidra`). Ghidra 12.2 declares JDK 25 or newer,
# while Ghidra 12.1 required JDK 21. REA needs a full JDK and a Ghidra
# installation whose native decompiler matches the host architecture at
# Ghidra/Features/Decompiler/os/<platform>/decompile.
#
# Ghidra's release archives ship native decompilers for linux_x86_64, mac_* and
# win_*, but not linux_arm_64 — Ghidra documents Linux ARM 64-bit as a
# "user-built native binaries" platform. This image must build on both
# architectures (msb boots a linux/arm64 guest on Apple silicon and a linux/amd64
# guest on x86_64), so on arm64 the decompiler is compiled from the C++ source
# bundled in the release zip. The bundled standalone Makefile predates arm64 (its
# OS/arch detection sends aarch64 down the x86_32 path), so ARCH_TYPE and OSDIR
# are overridden on the command line; each target gets its own make invocation
# because the Makefile selects its object directories by matching MAKECMDGOALS
# exactly, and a combined goal list skips the ghi_opt/sla_opt creation. On amd64
# the release already ships os/linux_x86_64/decompile and the build is skipped.
#
# Ghidra and the JDK live under /opt, off the cache disk the runtime mount
# shadows. JAVA_HOME points at an arch-neutral symlink so its value is stable.
ARG GHIDRA_VERSION=12.2
ARG GHIDRA_BUILD_DATE=20261016
RUN apt-get update && apt-get install -y --no-install-recommends \
        bison \
        flex \
        openjdk-25-jdk-headless \
        zlib1g-dev \
    && rm -rf /var/lib/apt/lists/* \
    && ln -sfn "$(dirname "$(dirname "$(readlink -f "$(command -v javac)")")")" /usr/lib/jvm/java-25 \
    && ghidra_root="/opt/ghidra/ghidra_${GHIDRA_VERSION}_PUBLIC" \
    && case "$(dpkg --print-architecture)" in \
         amd64) ghidra_platform=linux_x86_64 ;; \
         arm64) ghidra_platform=linux_arm_64 ;; \
         *) echo "unsupported architecture for Ghidra: $(dpkg --print-architecture)" >&2; exit 1 ;; \
       esac \
    && mkdir -p /opt/ghidra \
    && curl -fsSL -o /tmp/ghidra.zip "https://github.com/NationalSecurityAgency/ghidra/releases/download/Ghidra_${GHIDRA_VERSION}_build/ghidra_${GHIDRA_VERSION}_PUBLIC_${GHIDRA_BUILD_DATE}.zip" \
    && unzip -q /tmp/ghidra.zip -d /opt/ghidra \
    && rm -f /tmp/ghidra.zip \
    && if [ ! -x "$ghidra_root/Ghidra/Features/Decompiler/os/$ghidra_platform/decompile" ]; then \
         make -C "$ghidra_root/Ghidra/Features/Decompiler/src/decompile/cpp" ARCH_TYPE= OSDIR="$ghidra_platform" -j"$(nproc)" ghidra_opt \
         && make -C "$ghidra_root/Ghidra/Features/Decompiler/src/decompile/cpp" ARCH_TYPE= OSDIR="$ghidra_platform" -j"$(nproc)" sleigh_opt \
         && mkdir -p "$ghidra_root/Ghidra/Features/Decompiler/os/$ghidra_platform" \
         && cp "$ghidra_root/Ghidra/Features/Decompiler/src/decompile/cpp/ghidra_opt" "$ghidra_root/Ghidra/Features/Decompiler/os/$ghidra_platform/decompile" \
         && cp "$ghidra_root/Ghidra/Features/Decompiler/src/decompile/cpp/sleigh_opt" "$ghidra_root/Ghidra/Features/Decompiler/os/$ghidra_platform/sleigh" \
         && make -C "$ghidra_root/Ghidra/Features/Decompiler/src/decompile/cpp" clean; \
       fi \
    && chmod +x "$ghidra_root/support/analyzeHeadless" \
    && chmod -R a+rX /opt/ghidra
ENV GHIDRA_INSTALL_DIR=/opt/ghidra/ghidra_${GHIDRA_VERSION}_PUBLIC \
    JAVA_HOME=/usr/lib/jvm/java-25

# REA (`rea-agents`) — the reverse-engineering CLI for application and
# native-binary investigation — installed globally with the same pnpm pattern as
# playwright-core above. The package is pure JavaScript (Ghidra compiles REA's Java bridge
# at analysis time), so nothing native downloads at install. Node here is
# NodeSource current (26.x), which satisfies REA's engines field; REA rejects
# Node 23 and 25. The explicit --store-dir keeps the global on a path no runtime
# mount shadows, for the same reason as playwright-core.
#
# @latest is deliberately left to pnpm 11's default 1-day minimumReleaseAge
# supply-chain gate, so the resolved version is the newest release at least a day
# old and can briefly trail npm's newest. REA's Ghidra bridge is verified with
# Ghidra 12.1.4 and admits 12.2, so the 12.2 pairing is validated by the smoke
# test in this change; pin an exact version here if that pairing needs to stop
# floating.
RUN pnpm add -g rea-agents@latest --global-bin-dir /usr/local/bin --store-dir /opt/forge/.local/share/pnpm/store \
    && rm -rf /opt/forge/cache/* /opt/forge/cache/.[!.]* /opt/forge/cache/..?* \
    && chmod -R 0777 /opt/forge

# Hugging Face CLI (`hf`) via its official installer. HF_CLI_BIN_DIR puts the
# wrapper in /usr/local/bin, on PATH for any UID; the venv lands in $HOME/.hf-cli
# (/opt/forge/.hf-cli), which the runtime cache mount does not shadow. The
# installer builds the venv with `python3 -m venv`, so python3-venv (installed
# above) is required, and it reuses the uv installed above for speed. Model and
# dataset downloads stay on the cache disk through the XDG_CACHE_HOME default.
# --no-modify-path skips shell-rc edits (the wrapper is already on PATH);
# --exclude-skill keeps the build deterministic instead of writing an agent skill
# into HOME. The trailing rm drops whatever the install cached under the shadowed
# cache path, and the chmod keeps the tree readable by any exec UID.
RUN HF_CLI_BIN_DIR=/usr/local/bin bash -c 'curl -LsSf https://hf.co/cli/install.sh | bash -s -- --no-modify-path --exclude-skill' \
    && chmod -R a+rX /opt/forge/.hf-cli \
    && rm -rf /opt/forge/cache/* /opt/forge/cache/.[!.]* /opt/forge/cache/..?*

# GitHub CLI from GitHub's official apt repository, so `gh` is available for
# authenticated GitHub workflows inside the sandbox. Installed via the signed
# keyring the same way as Docker below; `curl` and the keyring dir come from the
# base packages.
RUN install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && chmod a+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

# Gitea CLI (`tea`) from its official release, so Gitea-authenticated workflows
# are available inside the sandbox. The release ships a single static binary per
# architecture; no archive is involved. The version matches the host CLI so
# commands and config semantics stay aligned.
ARG TEA_VERSION=0.16.0
ARG TEA_SHA256_AMD64=9c142c8a0b31485eea2387031c1c404f12b7141075eb4ffbd7ced49441590636
ARG TEA_SHA256_ARM64=0e14a036322eeb1fc55e266acafeb8490e523ed99f9232034ae74861e2339879
RUN case "$(dpkg --print-architecture)" in \
        amd64) tea_arch=amd64; tea_sha256="$TEA_SHA256_AMD64" ;; \
        arm64) tea_arch=arm64; tea_sha256="$TEA_SHA256_ARM64" ;; \
        *) echo "unsupported architecture for tea: $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac \
    && curl -fsSL -o /tmp/tea "https://gitea.com/gitea/tea/releases/download/v${TEA_VERSION}/tea-${TEA_VERSION}-linux-${tea_arch}" \
    && echo "${tea_sha256}  /tmp/tea" | sha256sum -c - \
    && install -m 0755 /tmp/tea /usr/local/bin/tea \
    && rm -f /tmp/tea \
    && tea --version

# Git credential helper for Gitea over HTTPS. The image never holds a real token:
# GITEA_TOKEN is msb's placeholder, substituted at the network boundary, and this
# helper returns it as the Basic-auth password only for the host named by
# GITEA_INSTANCE_URL. Scoping by that variable keeps the image free of any private
# host, and it is the same variable tea's environment login reads. A missing
# variable or token makes the helper decline, so git falls through to its normal
# prompt/other helpers instead of sending a placeholder anywhere.
RUN printf '%s\n' \
      '#!/bin/sh' \
      '[ "${1:-}" = "get" ] || exit 0' \
      'host=' \
      'protocol=' \
      'while IFS= read -r line; do' \
      '  [ -z "$line" ] && break' \
      '  case "$line" in' \
      '    host=*) host=${line#host=} ;;' \
      '    protocol=*) protocol=${line#protocol=} ;;' \
      '  esac' \
      'done' \
      '[ "$protocol" = "https" ] || exit 0' \
      '[ -n "$host" ] && [ -n "$GITEA_TOKEN" ] && [ -n "$GITEA_INSTANCE_URL" ] || exit 0' \
      'instance_host=$(printf "%s\n" "$GITEA_INSTANCE_URL" | sed -E "s#^[A-Za-z][A-Za-z0-9+.-]*://##; s#/.*##; s#^[^@]*@##")' \
      '[ "$host" = "$instance_host" ] || exit 0' \
      'printf "username=oauth2\npassword=%s\n" "$GITEA_TOKEN"' \
      > /usr/local/bin/git-credential-gitea \
    && chmod 0755 /usr/local/bin/git-credential-gitea \
    && git config --system --add credential.helper gitea \
    && [ "$(printf 'protocol=https\nhost=example.invalid\n\n' | GITEA_TOKEN=placeholder GITEA_INSTANCE_URL=https://example.invalid /usr/local/bin/git-credential-gitea get)" = "$(printf 'username=oauth2\npassword=placeholder')" ] \
    && [ -z "$(printf 'protocol=https\nhost=other.invalid\n\n' | GITEA_TOKEN=placeholder GITEA_INSTANCE_URL=https://example.invalid /usr/local/bin/git-credential-gitea get)" ] \
    && [ -z "$(printf 'protocol=http\nhost=example.invalid\n\n' | GITEA_TOKEN=placeholder GITEA_INSTANCE_URL=https://example.invalid /usr/local/bin/git-credential-gitea get)" ]

# ast-grep pinned to its release zip for the function-flow-reviewer rule sweeps;
# only `ast-grep` is linked, since the zip's `sg` would shadow Ubuntu's /usr/bin/sg.
ARG AST_GREP_VERSION=0.51.2
RUN case "$(dpkg --print-architecture)" in \
        amd64) ast_grep_arch=x86_64 ;; \
        arm64) ast_grep_arch=aarch64 ;; \
        *) echo "unsupported architecture for ast-grep: $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac \
    && curl -fsSL -o /tmp/ast-grep.zip "https://github.com/ast-grep/ast-grep/releases/download/${AST_GREP_VERSION}/app-${ast_grep_arch}-unknown-linux-gnu.zip" \
    && mkdir -p /opt/ast-grep \
    && unzip -q /tmp/ast-grep.zip -d /opt/ast-grep \
    && rm -f /tmp/ast-grep.zip \
    && ln -sf /opt/ast-grep/ast-grep /usr/local/bin/ast-grep \
    && chmod -R a+rX /opt/ast-grep \
    && ast-grep --version

# codegraph — the code index Forge queries for symbols, callers and affected
# tests. It is installed by default; setting the `codeGraph.install` Forge option
# to false builds this image with `--build-arg INSTALL_CODEGRAPH=false`, which
# skips it. It is installed under /opt/codegraph, off /opt/forge/cache,
# because the runtime cache-disk mount shadows everything the build writes under
# that path. The release tarball is downloaded directly instead of piping
# install.sh from main, so no part of the install is an unpinned input, and the
# version is pinned exactly because Forge parses codegraph's `--json` output.
# Release targets are named x64/arm64; any other architecture fails the build.
# The symlink lands in /usr/local/bin so the binary is on PATH for any exec UID,
# the trailing chmod keeps the tree readable by one, and `--version` is a
# build-time smoke check.
#
# The env block is image-wide and unconditional, so a sandbox that installs
# codegraph separately at runtime still runs with telemetry, the background
# daemon, and the file watcher disabled.
ARG CODEGRAPH_VERSION=v1.6.4
ARG INSTALL_CODEGRAPH=true
RUN if [ "$INSTALL_CODEGRAPH" = "true" ]; then \
        case "$(dpkg --print-architecture)" in \
            amd64) codegraph_arch=x64 ;; \
            arm64) codegraph_arch=arm64 ;; \
            *) echo "unsupported architecture for codegraph: $(dpkg --print-architecture)" >&2; exit 1 ;; \
        esac \
        && curl -fsSL -o /tmp/codegraph.tar.gz "https://github.com/colbymchenry/codegraph/releases/download/${CODEGRAPH_VERSION}/codegraph-linux-${codegraph_arch}.tar.gz" \
        && mkdir -p /opt/codegraph \
        && tar -xzf /tmp/codegraph.tar.gz -C /opt/codegraph --strip-components=1 \
        && rm -f /tmp/codegraph.tar.gz \
        && ln -sf /opt/codegraph/bin/codegraph /usr/local/bin/codegraph \
        && chmod -R a+rX /opt/codegraph \
        && codegraph --version; \
    fi
ENV CODEGRAPH_TELEMETRY=0 CODEGRAPH_NO_DAEMON=1 CODEGRAPH_NO_WATCH=1

ARG VHS_VERSION=0.12.1
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ttyd \
    && rm -rf /var/lib/apt/lists/* \
    && case "$(dpkg --print-architecture)" in \
         amd64) vhs_arch=x86_64 ;; \
         arm64) vhs_arch=arm64 ;; \
         *) echo "unsupported architecture for vhs: $(dpkg --print-architecture)" >&2; exit 1 ;; \
       esac \
    && curl -fsSL -o /tmp/vhs.tar.gz "https://github.com/charmbracelet/vhs/releases/download/v${VHS_VERSION}/vhs_${VHS_VERSION}_Linux_${vhs_arch}.tar.gz" \
    && tar -xzf /tmp/vhs.tar.gz -C /tmp \
    && install -m 0755 "/tmp/vhs_${VHS_VERSION}_Linux_${vhs_arch}/vhs" /usr/local/bin/vhs \
    && rm -rf /tmp/vhs.tar.gz "/tmp/vhs_${VHS_VERSION}_Linux_${vhs_arch}" \
    && ffmpeg -version && ffprobe -version && ttyd --version && vhs --version
ENV VHS_NO_SANDBOX=true

# Docker Engine from Docker's official apt repository. The microVM boots a real
# kernel, so the daemon runs natively — no privileged-container or nested-
# virtualization tricks. `/var/lib/docker` is mounted as a dedicated msb block
# device and public egress is the default, so `docker run` and registry pulls
# work out of the box. The `agent` user joins the `docker` group for socket
# access without sudo; starting the daemon itself stays root-only via the
# passwordless sudo granted above.
RUN install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc \
    && chmod a+r /etc/apt/keyrings/docker.asc \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list \
    && apt-get update \
    && apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
    && usermod -aG docker agent \
    && rm -rf /var/lib/apt/lists/*

# msb ignores ENTRYPOINT/CMD, so nothing starts dockerd at boot. This idempotent
# helper is the single way to ensure the daemon is running inside a sandbox: it
# starts dockerd detached (setsid, root-owned, log at /var/log/dockerd.log, stdin
# from /dev/null) and waits up to 60s for `docker info` to succeed, then exits
# non-zero with the log tail if the daemon never becomes ready. An flock
# serializes concurrent invocations so two simultaneous calls cannot start two
# daemons. It re-execs itself under the passwordless sudo rule above when called
# unprivileged, so `agent` can invoke it directly.
RUN cat > /usr/local/bin/forge-dockerd-start <<'EOF' && chmod 0755 /usr/local/bin/forge-dockerd-start
#!/bin/sh
set -u

lock=/var/run/forge-dockerd.lock
log=/var/log/dockerd.log
ready_timeout=60

# Already serving: nothing to do. `agent` is in the docker group, so this probe
# needs no elevation.
docker info >/dev/null 2>&1 && exit 0

# The daemon, its lock and its log all require root, so re-exec once under the
# passwordless sudo rule. This keeps the command callable as plain
# `forge-dockerd-start` from an unprivileged sandbox session.
if [ "$(id -u)" -ne 0 ]; then
    exec sudo -n "$0" "$@"
fi

# Serialize concurrent starts so only one daemon is ever launched.
exec 9>"$lock"
flock 9 || exit 1

# Someone else may have brought the daemon up while we waited for the lock.
docker info >/dev/null 2>&1 && exit 0

# A daemon is already starting but not yet answering: wait for it below.
if [ -f /var/run/docker.pid ] && kill -0 "$(cat /var/run/docker.pid)" 2>/dev/null; then
    :
else
    # Launch detached. `9>&-` closes the inherited lock fd in the daemon so the
    # flock is released when this script exits instead of being held open for
    # the daemon's lifetime.
    setsid dockerd >"$log" 2>&1 </dev/null 9>&- &
fi

elapsed=0
while [ "$elapsed" -lt "$ready_timeout" ]; do
    if docker info >/dev/null 2>&1; then
        exit 0
    fi
    sleep 1
    elapsed=$((elapsed + 1))
done

echo "dockerd did not become ready within ${ready_timeout}s; tail of $log:" >&2
tail -n 20 "$log" 2>/dev/null >&2
exit 1
EOF

RUN cat > /usr/local/bin/forge-cache-prune <<'EOF' && chmod 0755 /usr/local/bin/forge-cache-prune
#!/bin/sh
set -u
cache="${XDG_CACHE_HOME:-/opt/forge/cache}"

wipe() {
    rm -rf "$1" 2>/dev/null || sudo -n rm -rf "$1" || true
}

for entry in "$cache"/* "$cache"/.[!.]* "$cache"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    case "$entry" in
        "$cache"/uv-python|"$cache"/uv-tools|"$cache"/uv-bin) ;;
        "$cache"/cargo)
            wipe "$cache/cargo/registry"
            wipe "$cache/cargo/git"
            ;;
        "$cache"/go) wipe "$cache/go/pkg/mod" ;;
        *) wipe "$entry" ;;
    esac
done

sudo -n apt-get clean
sudo -n /usr/sbin/fstrim -v "$cache" 2>/dev/null || true
EOF

# Git LFS filters are configured system-wide so any repo's smudge/clean filters
# work without a per-user `git lfs install`; the apt package ships only the
# binary. The safe.directory wildcard then lets git operate on the msb-mounted
# project directory regardless of owner UID. The system-scope identity is a
# lowest-precedence fallback for fixtures that run `git commit` (HOME=/opt/forge
# hides any host ~/.gitconfig), so repo-local and global identities still win.
RUN git lfs install --system \
    && git config --system --add safe.directory '*' \
    && git config --system user.name "Forge Sandbox" \
    && git config --system user.email "forge-sandbox@localhost"

# Chromium headless shell is the build Playwright launches for headless tests.
# The Playwright block above installs the shell for the image's global
# playwright-core; this step adds the shell for the Playwright 1.63 release the
# legacy ffmpeg revision covers too. It runs last so changing the compatibility
# version does not invalidate any earlier image layer. Browsers are
# revision-locked, so a project on another Playwright version still installs its
# own matching shell.
ARG PLAYWRIGHT_LEGACY_HEADLESS_SHELL_VERSION=1.63.0
RUN pnpm dlx "playwright-core@${PLAYWRIGHT_LEGACY_HEADLESS_SHELL_VERSION}" install chromium-headless-shell \
    && rm -rf /opt/forge/cache/* /opt/forge/cache/.[!.]* /opt/forge/cache/..?* \
    && chmod -R 0777 /opt/forge

ARG BAWK_VERSION=0.1.1
ARG BAWK_SHA256_AMD64=d811d127d51830664fe3a366c9a8943dde49625a77b6d51809f9168343b9a0a4
ARG BAWK_SHA256_ARM64=0901611f1458dee32495c1066779bf5f1b74588948dfce0a4f5b94f6519cfc8d
ARG BJQ_VERSION=0.1.1
ARG BJQ_SHA256_AMD64=d1e54ee9a7af3a09183441ece842d0d402009f4b74042980a74ee575477f2852
ARG BJQ_SHA256_ARM64=0cdde2d0d8165cd9e4465078700ba9a6cd37ab0f255ae63d45ad14d11d9be26d
RUN apt-get update && apt-get install -y --no-install-recommends ugrep bfs \
    && rm -rf /var/lib/apt/lists/* \
    && case "$(dpkg --print-architecture)" in \
         amd64) blood_arch=linux-x86_64-baseline; bawk_sha256="$BAWK_SHA256_AMD64"; bjq_sha256="$BJQ_SHA256_AMD64" ;; \
         arm64) blood_arch=linux-arm64; bawk_sha256="$BAWK_SHA256_ARM64"; bjq_sha256="$BJQ_SHA256_ARM64" ;; \
         *) echo "unsupported architecture for Blood CLI tools: $(dpkg --print-architecture)" >&2; exit 1 ;; \
       esac \
    && tmp_dir="$(mktemp -d)" \
    && curl -fsSL -o "$tmp_dir/bawk.tar.gz" "https://blood-lang.org/releases/bawk/v${BAWK_VERSION}/bawk-${BAWK_VERSION}-${blood_arch}.tar.gz" \
    && echo "${bawk_sha256}  $tmp_dir/bawk.tar.gz" | sha256sum -c - \
    && mkdir -p "$tmp_dir/bawk" \
    && tar -xzf "$tmp_dir/bawk.tar.gz" -C "$tmp_dir/bawk" \
    && install -m 0755 "$(find "$tmp_dir/bawk" -type f -name bawk | head -n 1)" /usr/local/bin/bawk \
    && curl -fsSL -o "$tmp_dir/bjq.tar.gz" "https://blood-lang.org/releases/bjq/v${BJQ_VERSION}/bjq-${BJQ_VERSION}-${blood_arch}.tar.gz" \
    && echo "${bjq_sha256}  $tmp_dir/bjq.tar.gz" | sha256sum -c - \
    && mkdir -p "$tmp_dir/bjq" \
    && tar -xzf "$tmp_dir/bjq.tar.gz" -C "$tmp_dir/bjq" \
    && install -m 0755 "$(find "$tmp_dir/bjq" -type f -name bjq | head -n 1)" /usr/local/bin/bjq \
    && rm -rf "$tmp_dir" \
    && mkdir -p /opt/forge/shims \
    && for name in grep egrep fgrep zgrep zegrep zfgrep; do ln -sf /usr/bin/ugrep "/opt/forge/shims/$name"; done \
    && ln -sf /usr/bin/bfs /opt/forge/shims/find \
    && ln -sf /usr/local/bin/bawk /opt/forge/shims/awk \
    && ln -sf /usr/local/bin/bjq /opt/forge/shims/jq \
    && chmod -R a+rX /opt/forge/shims \
    && export PATH="/opt/forge/shims:$PATH" \
    && grep --version | grep -q ugrep \
    && find --version | grep -q bfs \
    && awk --version | grep -q bawk \
    && jq --version | grep -q bjq \
    && test "$(echo 'a b' | awk '{print $2}')" = b \
    && test "$(echo '{"a":1}' | jq -c .a)" = 1 \
    && test "$(printf 'x\n' | grep -c x)" = 1 \
    && test "$(find / -maxdepth 0 -print)" = /
ENV PATH=/opt/forge/shims:$PATH

# Return to the image's default user. `msb exec` (without `-u`) runs commands as
# this user, so agent commands are unprivileged by default.
USER agent
