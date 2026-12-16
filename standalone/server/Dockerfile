# Derived standalone-trial server image (ADR-0085, issue #1670).
#
# Build context is standalone/server/; pass the regular server image built
# with KAOIRO_PLAIN_HTTP=true (or matching TLS settings for CI probes) as BASE:
#   docker build --build-arg BASE=kaoiro-server:trial -t kaoiro-standalone-server:trial standalone/server
ARG BASE
FROM ${BASE}

USER root
COPY --chown=root:root standalone-server /app/bin/standalone-server
RUN chmod 0755 /app/bin/standalone-server
USER nobody

CMD ["/app/bin/standalone-server"]
