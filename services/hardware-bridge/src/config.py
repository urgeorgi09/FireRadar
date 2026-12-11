# FireRadar — Hardware Bridge
# SPDX-License-Identifier: AGPL-3.0-only
"""Runtime configuration loaded from environment variables."""

from __future__ import annotations

import os
from dataclasses import dataclass, field


@dataclass(frozen=True)
class BridgeConfig:
    # ── MQTT ─────────────────────────────────────────────────────────────────
    mqtt_host: str
    mqtt_port: int
    mqtt_username: str
    mqtt_password: str
    mqtt_client_id: str

    # ── API ───────────────────────────────────────────────────────────────────
    api_base_url: str
    api_service_token: str

    # ── MAVLink / SITL ────────────────────────────────────────────────────────
    # e.g. "tcp:sitl:5760" or "udp:0.0.0.0:14550"
    mavlink_endpoints: list[str]

    # ── Safety ────────────────────────────────────────────────────────────────
    # When false the bridge refuses to send any command to a non-simulated drone.
    allow_real_hardware: bool

    # ── Abort profile ─────────────────────────────────────────────────────────
    # Supported values: "RTL", "LOITER", "LAND"
    abort_mode: str

    # ── Telemetry ─────────────────────────────────────────────────────────────
    # How many seconds without a HEARTBEAT before marking the drone "lost".
    heartbeat_timeout_s: int

    # ── ACK ───────────────────────────────────────────────────────────────────
    ack_timeout_s: float
    ack_retries: int


def _require(key: str) -> str:
    value = os.environ.get(key)
    if not value:
        raise RuntimeError(f"Required environment variable {key!r} is not set")
    return value


def _require_api_token_if_enabled(api_base_url: str) -> str:
    """
    Return API_SERVICE_TOKEN when API integration is enabled.

    "Enabled" means API_BASE_URL points to a reachable service (the bridge
    will actually call it). An empty or absent token is a configuration error
    in that case — the bridge would silently send unauthenticated requests
    that the API will reject, which is worse than a clear startup failure.

    When API_BASE_URL is explicitly set to the empty string the caller has
    opted out of API integration, so no token is required.

    Token value is NEVER logged or included in the error message.
    """
    token = os.environ.get("API_SERVICE_TOKEN", "")
    if not token:
        # Only fail when the API integration is actually intended.
        # We detect "disabled" integration by an empty API_BASE_URL.
        effective_base = api_base_url.strip()
        if effective_base:
            raise RuntimeError(
                "API_SERVICE_TOKEN is required when API_BASE_URL is set. "
                "Set a strong secret token to authenticate the bridge with the API, "
                "or set API_BASE_URL='' to disable API integration. "
                "Do NOT use the token value in log output or error messages."
            )
    return token


def load_config() -> BridgeConfig:
    endpoints_raw = os.environ.get("MAVLINK_ENDPOINTS", "tcp:sitl:5760")
    endpoints = [e.strip() for e in endpoints_raw.split(",") if e.strip()]

    api_base_url = os.environ.get("API_BASE_URL", "http://api:3000")
    api_service_token = _require_api_token_if_enabled(api_base_url)

    return BridgeConfig(
        mqtt_host=_require("MQTT_HOST"),
        mqtt_port=int(os.environ.get("MQTT_PORT", "1883")),
        mqtt_username=_require("MQTT_USERNAME"),
        mqtt_password=_require("MQTT_PASSWORD"),
        mqtt_client_id=os.environ.get("MQTT_CLIENT_ID", "fireradar-bridge"),
        api_base_url=api_base_url,
        api_service_token=api_service_token,
        mavlink_endpoints=endpoints,
        allow_real_hardware=os.environ.get("ALLOW_REAL_HARDWARE", "false").lower() == "true",
        abort_mode=os.environ.get("ABORT_MODE", "RTL").upper(),
        heartbeat_timeout_s=int(os.environ.get("HEARTBEAT_TIMEOUT_S", "30")),
        ack_timeout_s=float(os.environ.get("ACK_TIMEOUT_S", "5.0")),
        ack_retries=int(os.environ.get("ACK_RETRIES", "3")),
    )
