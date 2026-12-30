# syntax=docker/dockerfile:1
FROM node:26-bookworm-slim

ENV NODE_ENV=production \
    PANGDUN_DATA=/var/lib/crewbot/instance \
    PANGDUN_PORT=8765
WORKDIR /app
RUN install -d -m 0700 -o node -g node /var/lib/crewbot
# Explicit allowlist: local environment files, logs, git objects and SQLite
# databases are never copied into an image layer.
COPY LICENSE ./
COPY src/ ./src/
COPY public/ ./public/
COPY scripts/backup.mjs ./scripts/backup.mjs
COPY scripts/crewbot-snapshot.mjs ./scripts/crewbot-snapshot.mjs
COPY config/bots.example.json ./config/bots.example.json
# A private checkout (umask 077) must still be readable by the existing
# application user. Only immutable program files are in /app.
RUN chgrp -R node /app && chmod -R u=rwX,g=rX,o= /app
USER node
HEALTHCHECK --interval=15s --timeout=4s --start-period=10s --retries=3 \
  CMD ["node","-e","const t=process.env.PANGDUN_TOKEN;if(!t)process.exit(1);fetch('http://127.0.0.1:'+process.env.PANGDUN_PORT+'/api/state',{headers:{Authorization:'Bearer '+t},signal:AbortSignal.timeout(2500)}).then(r=>{if(!r.ok)process.exitCode=1;return r.body?.cancel()}).catch(()=>{process.exitCode=1})"]
ENTRYPOINT ["node","src/cli.mjs"]
