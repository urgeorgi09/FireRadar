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


def load_config() -> BridgeConfig:
    endpoints_raw = os.environ.get("MAVLINK_ENDPOINTS", "tcp:sitl:5760")
    endpoints = [e.strip() for e in endpoints_raw.split(",") if e.strip()]

    return BridgeConfig(
        mqtt_host=_require("MQTT_HOST"),
        mqtt_port=int(os.environ.get("MQTT_PORT", "1883")),
        mqtt_username=_require("MQTT_USERNAME"),
        mqtt_password=_require("MQTT_PASSWORD"),
        mqtt_client_id=os.environ.get("MQTT_CLIENT_ID", "fireradar-bridge"),
        api_base_url=os.environ.get("API_BASE_URL", "http://api:3000"),
        api_service_token=os.environ.get("API_SERVICE_TOKEN", ""),
        mavlink_endpoints=endpoints,
        allow_real_hardware=os.environ.get("ALLOW_REAL_HARDWARE", "false").lower() == "true",
        abort_mode=os.environ.get("ABORT_MODE", "RTL").upper(),
        heartbeat_timeout_s=int(os.environ.get("HEARTBEAT_TIMEOUT_S", "30")),
        ack_timeout_s=float(os.environ.get("ACK_TIMEOUT_S", "5.0")),
        ack_retries=int(os.environ.get("ACK_RETRIES", "3")),
    )
