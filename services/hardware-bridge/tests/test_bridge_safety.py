# FireRadar — Hardware Bridge
# SPDX-License-Identifier: AGPL-3.0-only
"""
Tests for ALLOW_REAL_HARDWARE safety gate.

Verifies that:
  - Commands to simulated drones always pass through.
  - Commands to real drones are blocked when ALLOW_REAL_HARDWARE=false.
  - Commands to real drones are allowed when ALLOW_REAL_HARDWARE=true.
  - An alarm is published to MQTT when a command is refused.
"""

from __future__ import annotations

from unittest.mock import MagicMock, patch, call
import threading
import time
import types

import pytest

from src.config import BridgeConfig
from src.main import Bridge, DroneRegistry
from src.mavlink_client import DroneSnapshot


def _make_config(allow_real: bool = False) -> BridgeConfig:
    return BridgeConfig(
        mqtt_host="mqtt",
        mqtt_port=1883,
        mqtt_username="u",
        mqtt_password="p",
        mqtt_client_id="test",
        api_base_url="http://api:3000",
        api_service_token="tok",
        mavlink_endpoints=["tcp:sitl:5760"],
        allow_real_hardware=allow_real,
        abort_mode="RTL",
        heartbeat_timeout_s=30,
        ack_timeout_s=5.0,
        ack_retries=3,
    )


def _make_bridge(allow_real: bool = False) -> tuple[Bridge, MagicMock, MagicMock, MagicMock]:
    """Return (bridge, mock_mav, mock_mqtt, mock_api) without connecting anything."""
    cfg = _make_config(allow_real)
    bridge = Bridge.__new__(Bridge)
    bridge._cfg = cfg
    bridge._mav  = MagicMock()
    bridge._mqtt = MagicMock()
    bridge._api  = MagicMock()
    bridge._registry = DroneRegistry()
    bridge._stop = threading.Event()
    bridge._last_heartbeat: dict = {}
    bridge._lost_drones: set = set()
    return bridge, bridge._mav, bridge._mqtt, bridge._api


# ── Simulated drone — always allowed ─────────────────────────────────────────

class TestSimulatedDroneAlwaysAllowed:
    def test_abort_sent_for_simulated_drone(self):
        bridge, mock_mav, mock_mqtt, _ = _make_bridge(allow_real=False)
        bridge._registry.register(sysid=10, drone_id=1, is_simulated=True)
        mock_mav.set_mode.return_value = True

        bridge._on_command(10, {"type": "abort", "mission_id": 42})

        mock_mav.set_mode.assert_called_once()
        # No alarm published
        mock_mqtt.publish_alarm.assert_not_called()

    def test_abort_allowed_even_when_real_hardware_flag_false(self):
        """is_simulated=True overrides the ALLOW_REAL_HARDWARE flag."""
        bridge, mock_mav, mock_mqtt, _ = _make_bridge(allow_real=False)
        bridge._registry.register(sysid=11, drone_id=2, is_simulated=True)
        mock_mav.set_mode.return_value = True

        bridge._on_command(11, {"type": "abort", "mission_id": 99})

        mock_mav.set_mode.assert_called_once()
        mock_mqtt.publish_alarm.assert_not_called()


# ── Real drone + ALLOW_REAL_HARDWARE=false → refused ─────────────────────────

class TestRealDroneBlocked:
    def test_abort_refused_for_real_drone(self):
        bridge, mock_mav, mock_mqtt, _ = _make_bridge(allow_real=False)
        bridge._registry.register(sysid=20, drone_id=3, is_simulated=False)

        bridge._on_command(20, {"type": "abort", "mission_id": 55})

        # MAVLink command must NOT have been sent
        mock_mav.set_mode.assert_not_called()
        mock_mav.send_command_long.assert_not_called()

    def test_alarm_published_on_refusal(self):
        bridge, mock_mav, mock_mqtt, _ = _make_bridge(allow_real=False)
        bridge._registry.register(sysid=21, drone_id=4, is_simulated=False)

        bridge._on_command(21, {"type": "abort", "mission_id": 60})

        mock_mqtt.publish_alarm.assert_called_once()
        alarm_payload = mock_mqtt.publish_alarm.call_args[0][0]
        assert alarm_payload["type"] == "command_refused"
        assert alarm_payload["sysid"] == 21

    def test_sync_refused_for_real_drone(self):
        bridge, mock_mav, mock_mqtt, _ = _make_bridge(allow_real=False)
        bridge._registry.register(sysid=22, drone_id=5, is_simulated=False)

        bridge._on_command(22, {"type": "sync", "mission_id": 70})

        # sync does not call MAVLink, but the guard runs before that
        mock_mqtt.publish_alarm.assert_called_once()


# ── Real drone + ALLOW_REAL_HARDWARE=true → allowed ──────────────────────────

class TestRealDroneAllowed:
    def test_abort_allowed_for_real_drone(self):
        bridge, mock_mav, mock_mqtt, _ = _make_bridge(allow_real=True)
        bridge._registry.register(sysid=30, drone_id=6, is_simulated=False)
        mock_mav.set_mode.return_value = True

        bridge._on_command(30, {"type": "abort", "mission_id": 80})

        mock_mav.set_mode.assert_called_once()
        mock_mqtt.publish_alarm.assert_not_called()


# ── ACK → API ─────────────────────────────────────────────────────────────────

class TestAckReporting:
    def test_successful_abort_acks_api(self):
        bridge, mock_mav, _, mock_api = _make_bridge(allow_real=False)
        bridge._registry.register(sysid=40, drone_id=7, is_simulated=True)
        mock_mav.set_mode.return_value = True

        bridge._on_command(40, {"type": "abort", "mission_id": 100})

        mock_api.ack_mission.assert_called_once_with(100, True)

    def test_failed_abort_acks_api_with_false(self):
        bridge, mock_mav, mock_mqtt, mock_api = _make_bridge(allow_real=False)
        bridge._registry.register(sysid=41, drone_id=8, is_simulated=True)
        mock_mav.set_mode.return_value = False  # MAVLink refused

        bridge._on_command(41, {"type": "abort", "mission_id": 101})

        mock_api.ack_mission.assert_called_once_with(101, False)
        # Alarm should be published for failed command
        mock_mqtt.publish_alarm.assert_called_once()
        alarm = mock_mqtt.publish_alarm.call_args[0][0]
        assert alarm["type"] == "command_failed"

    def test_no_mission_id_no_ack_call(self):
        bridge, mock_mav, _, mock_api = _make_bridge(allow_real=False)
        bridge._registry.register(sysid=42, drone_id=9, is_simulated=True)
        mock_mav.set_mode.return_value = True

        bridge._on_command(42, {"type": "abort"})  # no mission_id

        mock_api.ack_mission.assert_not_called()


# ── Heartbeat watchdog ────────────────────────────────────────────────────────

class TestHeartbeatWatchdog:
    def test_lost_event_fired_after_timeout(self):
        bridge, _, mock_mqtt, mock_api = _make_bridge(allow_real=False)
        bridge._registry.register(sysid=50, drone_id=10, is_simulated=True)

        # Simulate last heartbeat 60s ago
        bridge._last_heartbeat[50] = time.time() - 60

        # Run the lost handler directly
        bridge._on_drone_lost(50)

        mock_mqtt.publish_alarm.assert_called_once()
        alarm = mock_mqtt.publish_alarm.call_args[0][0]
        assert alarm["type"] == "drone_lost"
        assert alarm["sysid"] == 50

        mock_api.mark_drone_lost.assert_called_once_with(10, 50, reason="heartbeat_timeout")

    def test_recovered_drone_clears_lost_flag(self):
        bridge, mock_mav, _, _ = _make_bridge(allow_real=False)
        bridge._registry.register(sysid=51, drone_id=11, is_simulated=True)
        bridge._lost_drones.add(51)

        # Simulate incoming heartbeat snapshot
        snap = DroneSnapshot(sysid=51, last_heartbeat_at=time.time())
        bridge._on_telemetry(snap)

        assert 51 not in bridge._lost_drones
