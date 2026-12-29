# opencode-sandbox: pinned OpenCode + Bun with a local model backend.
# See contrib/opencode-sandbox/README.md.
FROM ubuntu:24.04

ARG OPENCODE_VERSION=2.6.7
ARG OPENCODE_TARBALL_SHA256=528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217
ARG BUN_VERSION=1.4.4
ARG BUN_ZIP_SHA256=bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c

ENV DEBIAN_FRONTEND=noninteractive
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash \
        ca-certificates \
        coreutils \
        curl \
        diffutils \
        findutils \
        git \
        gzip \
        python3 \
        sed \
        tar \
        unzip \
    && rm -rf /var/lib/apt/lists/*

# Pinned release assets: Docker verifies the archive digest before extraction.
ADD --checksum=sha256:${OPENCODE_TARBALL_SHA256} \
    "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-x64.tar.gz" \
    /tmp/opencode.tar.gz
ADD --checksum=sha256:${BUN_ZIP_SHA256} \
    "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" \
    /tmp/bun.zip

RUN mkdir -p /tmp/opencode-extract /tmp/bun-extract \
    && tar -xzf /tmp/opencode.tar.gz -C /tmp/opencode-extract \
    && OPENCODE_FILE="$(find /tmp/opencode-extract -type f -name opencode -perm /111 | head -n 1)" \
    && test -n "$OPENCODE_FILE" \
    && install -m 0755 "$OPENCODE_FILE" /usr/local/bin/opencode \
    && unzip -q /tmp/bun.zip -d /tmp/bun-extract \
    && BUN_FILE="$(find /tmp/bun-extract -type f -name bun -perm /111 | head -n 1)" \
    && test -n "$BUN_FILE" \
    && install -m 0755 "$BUN_FILE" /usr/local/bin/bun \
    && ln -sf /usr/local/bin/bun /usr/local/bin/bunx \
    && test "$(/usr/local/bin/opencode --version)" = "opencode v${OPENCODE_VERSION}" \
    && test "$(/usr/local/bin/bun --version)" = "${BUN_VERSION}" \
    && rm -rf /tmp/opencode.tar.gz /tmp/bun.zip /tmp/opencode-extract /tmp/bun-extract

COPY mock_openai_gateway.py openai_alias_proxy.py redaction.py sandbox_paths.py \
    suite_runner.py bundle.py scorecard.py entrypoint.sh /opt/opencode-sandbox/
COPY scenarios /opt/opencode-sandbox/scenarios

RUN (id -u ubuntu >/dev/null 2>&1 && userdel -r ubuntu || true) \
    && useradd --uid 1000 --create-home --shell /bin/bash sandbox \
    && chmod 0755 \
        /opt/opencode-sandbox/entrypoint.sh \
        /opt/opencode-sandbox/mock_openai_gateway.py \
        /opt/opencode-sandbox/openai_alias_proxy.py \
    && chmod 0755 \
        /opt/opencode-sandbox/suite_runner.py \
        /opt/opencode-sandbox/bundle.py \
        /opt/opencode-sandbox/scorecard.py \
    && mkdir -p /workspace /sandbox/home /audit/.audit-traces \
        /sandbox/home/.run /sandbox/home/.bin /sandbox/home/.template \
    && ln -s /sandbox/home/.run /sandbox/run \
    && ln -s /sandbox/home/.bin /sandbox/bin \
    && ln -s /sandbox/home/.template /sandbox/template \
    && chown -R sandbox:sandbox /workspace /sandbox /audit

USER sandbox
ENV HOME=/sandbox/home
ENV XDG_CONFIG_HOME=/sandbox/home/.config \
    XDG_DATA_HOME=/sandbox/home/.local/share \
    XDG_STATE_HOME=/sandbox/home/.local/state \
    XDG_CACHE_HOME=/sandbox/home/.cache
WORKDIR /workspace
ENTRYPOINT ["/opt/opencode-sandbox/entrypoint.sh"]
