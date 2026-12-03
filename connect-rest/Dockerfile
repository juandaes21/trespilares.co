FROM node:22-alpine
RUN apk add --no-cache su-exec
WORKDIR /app
COPY connect-rest/server.mjs connect-rest/server.test.mjs ./
RUN node --test server.test.mjs
USER node
EXPOSE 8080
CMD ["sh","-c","if [ -n \"${CONNECT_AUDIT_DIR:-}\" ]; then\n  if [ \"$CONNECT_AUDIT_DIR\" = /data/audit ] && [ \"$(id -u)\" = 0 ] && awk '$5 == \"/data\" {found=1} END {exit !found}' /proc/self/mountinfo && mkdir -p /data/audit && chown node:node /data/audit && chmod 700 /data/audit && su-exec node:node sh -ec 'p=$(mktemp \"$CONNECT_AUDIT_DIR/.probe.XXXXXX\"); rm \"$p\"'; then\n    echo \"Persistent audit storage ready\"\n  else\n    echo \"Persistent audit storage unavailable; outbound remains blocked\" >&2\n    unset CONNECT_AUDIT_DIR\n  fi\nfi\nif [ \"$(id -u)\" = 0 ]; then exec su-exec node:node node server.mjs; else exec node server.mjs; fi"]
