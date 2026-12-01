# The yomorai CLI and MCP server with Chromium and its system libraries, for CI systems other than GitHub
# Actions (GitLab, Jenkins, Buildkite, ...). Built by the release workflow from the published npm package, so
# the image runs exactly what `npx yomorai` runs:
#
#   docker run --rm ghcr.io/shashikanth-a/yomorai yomorai review --production https://www.example.com --preview https://pr-42.example.com
#
# As a CI job image (GitLab: `image: ghcr.io/shashikanth-a/yomorai`, then `script: yomorai review ...`), the job's
# shell runs `yomorai` from the PATH: there is no entrypoint to override, and the job runs as the CI system's
# user, who owns the checkout it mounts. Chromium runs without its sandbox, as Playwright starts it in containers.
#
FROM node:26-bookworm-slim

ARG VERSION
LABEL org.opencontainers.image.source="https://github.com/shashikanth-a/yomorai" \
      org.opencontainers.image.description="Yomorai: intent-aware frontend pull-request reviews in real browsers" \
      org.opencontainers.image.licenses="MIT"

# Browsers in a fixed, shared location, whichever user the CI system runs the job as.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    NODE_ENV=production

RUN test -n "$VERSION" \
 && npm install --global --no-audit --no-fund "yomorai@${VERSION}" \
 && yomorai install-browser --with-deps \
 && rm -rf /var/lib/apt/lists/* /root/.npm \
 && chmod -R a+rX /ms-playwright

WORKDIR /work
CMD ["yomorai", "--help"]
