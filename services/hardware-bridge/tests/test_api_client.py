# FireRadar — Hardware Bridge
# SPDX-License-Identifier: AGPL-3.0-only
"""
Tests for api_client.py — HTTP contract and 409 semantics.

Verifies:
  - Successful responses (2xx) are reported as True.
  - Non-transient HTTP errors are reported as False.
  - Transport errors are reported as False after all retries.
  - 409 on telemetry and mark_drone_lost is treated as idempotent success.
  - 409 on ack_mission(success=True) is treated as idempotent success.
  - 409 on ack_mission(success=False) is NOT treated as success (not idempotent).
  - Network failures do not propagate as True (not misreported as success).
  - Token value is NOT included in log messages (no accidental leakage).
"""

from __future__ import annotations

import logging
import pytest
import httpx
import respx

from src.api_client import APIClient


BASE_URL = "http://api.test"
SERVICE_TOKEN = "test-bridge-service-token-32ch"


def _client() -> APIClient:
    return APIClient(base_url=BASE_URL, service_token=SERVICE_TOKEN)


# ── Telemetry ─────────────────────────────────────────────────────────────────

class TestPatchTelemetry:
    @respx.mock
    def test_success_200(self):
        respx.patch(f"{BASE_URL}/drones/1/telemetry").mock(return_value=httpx.Response(200))
        assert _client().patch_telemetry(1, battery_pct=85.0, last_heartbeat_at=None) is True

    @respx.mock
    def test_409_treated_as_success(self):
        """Duplicate telemetry update (already applied) must return True."""
        respx.patch(f"{BASE_URL}/drones/1/telemetry").mock(return_value=httpx.Response(409))
        assert _client().patch_telemetry(1, battery_pct=85.0, last_heartbeat_at=None) is True

    @respx.mock
    def test_500_returns_false(self):
        respx.patch(f"{BASE_URL}/drones/1/telemetry").mock(return_value=httpx.Response(500))
        assert _client().patch_telemetry(1, battery_pct=85.0, last_heartbeat_at=None) is False

    @respx.mock
    def test_transport_error_returns_false(self):
        respx.patch(f"{BASE_URL}/drones/1/telemetry").mock(side_effect=httpx.ConnectError("refused"))
        assert _client().patch_telemetry(1, battery_pct=85.0, last_heartbeat_at=None) is False

    @respx.mock
    def test_auth_header_is_sent(self):
        route = respx.patch(f"{BASE_URL}/drones/1/telemetry").mock(return_value=httpx.Response(200))
        _client().patch_telemetry(1, battery_pct=50.0, last_heartbeat_at=1700000000.0)
        request = route.calls[0].request
        assert request.headers["authorization"] == f"Bearer {SERVICE_TOKEN}"

    def test_token_not_in_log_on_error(self, caplog):
        """Token value must never appear in log output."""
        with respx.mock:
            respx.patch(f"{BASE_URL}/drones/1/telemetry").mock(return_value=httpx.Response(503))
            with caplog.at_level(logging.WARNING):
                _client().patch_telemetry(1, battery_pct=85.0, last_heartbeat_at=None)
        for record in caplog.records:
            assert SERVICE_TOKEN not in record.getMessage()


# ── Mark drone lost ───────────────────────────────────────────────────────────

class TestMarkDroneLost:
    @respx.mock
    def test_success_200(self):
        respx.post(f"{BASE_URL}/drones/1/lost").mock(return_value=httpx.Response(200))
        assert _client().mark_drone_lost(1, sysid=10) is True

    @respx.mock
    def test_409_treated_as_success(self):
        """Drone already marked lost — idempotent, must return True."""
        respx.post(f"{BASE_URL}/drones/1/lost").mock(return_value=httpx.Response(409))
        assert _client().mark_drone_lost(1, sysid=10) is True

    @respx.mock
    def test_500_returns_false(self):
        respx.post(f"{BASE_URL}/drones/1/lost").mock(return_value=httpx.Response(500))
        assert _client().mark_drone_lost(1, sysid=10) is False

    @respx.mock
    def test_transport_error_returns_false(self):
        respx.post(f"{BASE_URL}/drones/1/lost").mock(side_effect=httpx.ConnectTimeout("timeout"))
        assert _client().mark_drone_lost(1, sysid=10) is False


# ── ACK mission ───────────────────────────────────────────────────────────────

class TestAckMission:
    @respx.mock
    def test_success_true_200(self):
        respx.post(f"{BASE_URL}/drones/missions/5/bridge-ack").mock(return_value=httpx.Response(200))
        assert _client().ack_mission(5, success=True) is True

    @respx.mock
    def test_success_false_200(self):
        respx.post(f"{BASE_URL}/drones/missions/5/bridge-ack").mock(return_value=httpx.Response(200))
        assert _client().ack_mission(5, success=False) is True

    @respx.mock
    def test_success_true_409_treated_as_success(self):
        """Duplicate success ACK is idempotent — must return True."""
        respx.post(f"{BASE_URL}/drones/missions/5/bridge-ack").mock(return_value=httpx.Response(409))
        assert _client().ack_mission(5, success=True) is True

    @respx.mock
    def test_success_false_409_not_treated_as_success(self):
        """
        Failed-mission ACK with 409 means the state machine refused the transition.
        This is NOT idempotent success — the failure was not recorded.
        Must return False so the caller knows to retry or escalate.
        """
        respx.post(f"{BASE_URL}/drones/missions/5/bridge-ack").mock(return_value=httpx.Response(409))
        assert _client().ack_mission(5, success=False) is False

    @respx.mock
    def test_transport_error_returns_false(self):
        respx.post(f"{BASE_URL}/drones/missions/5/bridge-ack").mock(
            side_effect=httpx.ConnectError("refused")
        )
        assert _client().ack_mission(5, success=True) is False

    @respx.mock
    def test_404_returns_false(self):
        """An unknown mission ID must return False, not raise."""
        respx.post(f"{BASE_URL}/drones/missions/999/bridge-ack").mock(return_value=httpx.Response(404))
        assert _client().ack_mission(999, success=True) is False
