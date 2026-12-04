# herdr-web: the web app + its own herdr-core, in one image. No data in here: everything
# persistent is in /data (the container's home), a mounted folder. See docker-compose.yml.
FROM oven/bun:1.4.5

# ssh: herdr-core reaches every machine over ssh. curl: installer + healthcheck. zip + python3: folder download (server/files.ts) on this computer.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-client ca-certificates curl zip python3-minimal \
 && rm -rf /var/lib/apt/lists/*

# ssh reads the account's home from /etc/passwd (/root), not $HOME: point it at /data/.ssh,
# so the key and known hosts live in the mounted folder. Your own key (optional ./ssh: id_ed25519 and/or
# id_rsa) is copied in by the entrypoint; with neither, Add machine makes an id_ed25519.
RUN printf 'Host *\n  IdentityFile /data/.ssh/id_rsa\n  IdentityFile /data/.ssh/id_ed25519\n  UserKnownHostsFile /data/.ssh/known_hosts\n' > /etc/ssh/ssh_config.d/herdr-web.conf

# herdr-core from its official installer (checks the download's sha256). Pin with --build-arg HC_VERSION=0.1.21.
ARG HC_VERSION=
RUN curl -fsSL https://releases.herdr.dev/core/install.sh | HC_INSTALL_DIR=/usr/local/bin HC_VERSION="$HC_VERSION" sh \
 && herdr-core --version

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY tsconfig.json ./
COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY server ./server
COPY web ./web
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh

ENV NODE_ENV=production \
    HOME=/data \
    XDG_RUNTIME_DIR=/run/herdr \
    HC_BIN=/usr/local/bin/herdr-core \
    HERDR_WEB_LOCAL=0 \
    HERDR_WEB_HOST=0.0.0.0 \
    HERDR_WEB_PORT=8080

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/api/health || exit 1
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
