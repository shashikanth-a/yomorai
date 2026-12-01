# The yomorai CLI and MCP server with Chromium and its system libraries, for CI systems other than GitHub
# Actions (GitLab, Jenkins, Buildkite, ...). Built by the release workflow from the published npm package, so
# the image runs exactly what `npx yomorai` runs:
#
#   docker run --rm ghcr.io/shashikanth-a/yomorai review --production https://www.example.com --preview https://pr-42.example.com
#
FROM node:26-bookworm-slim

ARG VERSION
LABEL org.opencontainers.image.source="https://github.com/shashikanth-a/yomorai" \
      org.opencontainers.image.description="Yomorai: intent-aware frontend pull-request reviews in real browsers" \
      org.opencontainers.image.licenses="MIT"

# Browsers in a shared location, so the unprivileged user below can launch them.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    NODE_ENV=production

RUN test -n "$VERSION" \
 && npm install --global --no-audit --no-fund "yomorai@${VERSION}" \
 && yomorai install-browser --with-deps \
 && rm -rf /var/lib/apt/lists/* /root/.npm \
 && useradd --create-home --uid 10001 yomorai

USER yomorai
WORKDIR /work
ENTRYPOINT ["yomorai"]
CMD ["--help"]
