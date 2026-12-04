#!/bin/sh
# Starts herdr-core (its state lives in /data, the mounted home) and then herdr-web.
set -e
mkdir -p /data "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
mkdir -p -m 700 /data/.ssh
# Your own ssh key, when present (./ssh, mounted at /keys): ssh wants it 600, a mounted file may not be
for k in id_ed25519 id_rsa; do
  if [ -f "/keys/$k" ]; then
    install -m 600 "/keys/$k" "/data/.ssh/$k"
    install -m 644 "/keys/$k.pub" "/data/.ssh/$k.pub"
  fi
done
herdr-core server start >/dev/null
echo "herdr-core $(herdr-core --version | cut -d' ' -f2) running; machines: $(herdr-core machine ls --json | tr -d '\n' | head -c 300)"
exec bun /app/server/index.ts
