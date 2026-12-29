# agy-sandbox: pinned agy in Enterprise Gateway mode with a local model
# backend. See contrib/agy-sandbox/README.md.
FROM ubuntu:24.04

# #1427 deliberate audit pin: keep 1.6.4 tarball + sha for reproducibility;
# live-host auto-update drift to 1.6.5 is recorded in docs/GROUND_TRUTH.md §1.
ARG AGY_VERSION=1.6.4
ARG AGY_SHA256=043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9
ARG AGY_TARBALL_SHA256=67034c90fbd89a50bf474a1031c2aef8a4af9233ee9bab085a103636cd417ff0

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
    && rm -rf /var/lib/apt/lists/*

# Tarball digest for the pinned release asset; override together with
# AGY_VERSION and AGY_SHA256 when building a different release.
ADD --checksum=sha256:${AGY_TARBALL_SHA256} \
    "https://github.com/google-antigravity/antigravity-cli/releases/download/${AGY_VERSION}/agy_cli_linux_x64.tar.gz" \
    /tmp/agy.tar.gz

RUN mkdir -p /tmp/agy-extract \
    && tar -xzf /tmp/agy.tar.gz -C /tmp/agy-extract \
    && AGY_FILE="$(find /tmp/agy-extract -type f \( -name agy -o -name antigravity \) -perm /111 | head -n 1)" \
    && test -n "$AGY_FILE" \
    && echo "${AGY_SHA256}  ${AGY_FILE}" | sha256sum -c - \
    && install -m 0755 "$AGY_FILE" /usr/local/bin/agy \
    && rm -rf /tmp/agy.tar.gz /tmp/agy-extract \
    && test "$(sha256sum /usr/local/bin/agy | awk '{print $1}')" = "${AGY_SHA256}"

COPY mock_gateway.py alias_proxy.py redaction.py sandbox_paths.py entrypoint.sh /opt/agy-sandbox/
COPY scenarios /opt/agy-sandbox/scenarios

RUN (id -u ubuntu >/dev/null 2>&1 && userdel -r ubuntu || true) \
    && useradd --uid 1000 --create-home --shell /bin/bash sandbox \
    && chmod 0755 /opt/agy-sandbox/entrypoint.sh /opt/agy-sandbox/mock_gateway.py /opt/agy-sandbox/alias_proxy.py \
    && mkdir -p /workspace /sandbox/home /sandbox/run /audit/.audit-traces \
    && chown -R sandbox:sandbox /workspace /sandbox /audit

USER sandbox
ENV HOME=/sandbox/home
WORKDIR /workspace
ENTRYPOINT ["/opt/agy-sandbox/entrypoint.sh"]
