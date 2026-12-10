# FireRadar — Hardware Bridge
# SPDX-License-Identifier: AGPL-3.0-only
#
# Build context: services/hardware-bridge/
# Multi-stage build:
#   builder — installs dependencies into a venv
#   final   — copies only the venv + source, runs as a non-root user

FROM python:3.12-slim AS builder

WORKDIR /build

# System deps required by pymavlink (C extension)
RUN apt-get update -qq \
    && apt-get install -y --no-install-recommends gcc libpython3-dev \
    && rm -rf /var/lib/apt/lists/*

COPY pyproject.toml ./
RUN pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir hatchling \
    && pip install --no-cache-dir .

# ── Final image ───────────────────────────────────────────────────────────────
FROM python:3.12-slim AS final

# Non-root user
RUN useradd --system --no-create-home --shell /bin/false bridge

WORKDIR /app

# Copy installed packages and bridge source
COPY --from=builder /usr/local/lib/python3.12/site-packages /usr/local/lib/python3.12/site-packages
COPY --from=builder /usr/local/bin /usr/local/bin
COPY src ./src

USER bridge

# ALLOW_REAL_HARDWARE defaults to false — must be explicitly set to true for real flight
ENV ALLOW_REAL_HARDWARE=false
ENV ABORT_MODE=RTL
ENV HEARTBEAT_TIMEOUT_S=30
ENV ACK_TIMEOUT_S=5.0
ENV ACK_RETRIES=3

CMD ["python", "-m", "src.main"]
