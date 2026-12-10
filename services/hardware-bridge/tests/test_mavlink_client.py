# FireRadar — Hardware Bridge
# SPDX-License-Identifier: AGPL-3.0-only
"""
Tests for MAVLinkClient — message parsing and ACK logic.

We do NOT start a real MAVLink connection; instead we drive the internal
_handle_message / _on_command_ack / _on_heartbeat / _on_battery methods
directly with pre-recorded message stubs.
"""

from __future__ import annotations

import threading
import time
import types
from unittest.mock import MagicMock, patch

import pytest

from src.mavlink_client import (
    MAVLinkClient,
    AckWaiter,
    DroneSnapshot,
    MAV_RESULT_ACCEPTED,
    MAV_RESULT_DENIED,
    MAV_RESULT_IN_PROGRESS,
    MSG_HEARTBEAT,
    MSG_SYS_STATUS,
    MSG_BATTERY_STATUS,
    MSG_COMMAND_ACK,
)


# ── Helpers ───────────────────────────────────────────────────────────────────

def _make_msg(type_name: str, **fields) -> object:
    """Construct a minimal fake MAVLink message object."""
    msg = types.SimpleNamespace(**fields)
    msg.get_type = lambda: type_name
    # Simulate pymavlink _header with srcSystem
    msg._header = types.SimpleNamespace(srcSystem=fields.get("_sysid", 1))
    msg.get_srcSystem = lambda: fields.get("_sysid", 1)
    return msg


def _client_no_connect(endpoint: str = "tcp:localhost:5760") -> MAVLinkClient:
    """Return a MAVLinkClient without calling connect() — safe for unit tests."""
    c = MAVLinkClient(endpoint)
    # Inject a fake mav conn to prevent AttributeError in _do_send_command_long
    fake_mav = MagicMock()
    c._conn = fake_mav
    return c


# ── AckWaiter ─────────────────────────────────────────────────────────────────

class TestAckWaiter:
    def test_wait_times_out(self):
        w = AckWaiter(command=400)
        got = w.wait(timeout=0.05)
        assert not got
        assert w.result is None

    def test_satisfy_unblocks(self):
        w = AckWaiter(command=400)

        def _satisfy():
            time.sleep(0.03)
            w.satisfy(MAV_RESULT_ACCEPTED)

        threading.Thread(target=_satisfy, daemon=True).start()
        got = w.wait(timeout=0.5)
        assert got
        assert w.result == MAV_RESULT_ACCEPTED


# ── Heartbeat parsing ─────────────────────────────────────────────────────────

class TestHeartbeat:
    def test_heartbeat_creates_snapshot(self):
        client = _client_no_connect()
        hb = _make_msg(
            MSG_HEARTBEAT,
            _sysid=5,
            custom_mode=11,   # RTL
            base_mode=0x81,   # ARMED + custom
        )
        client._handle_message(hb)
        snap = client.get_snapshot(5)
        assert snap is not None
        assert snap.sysid == 5
        assert snap.custom_mode == 11
        assert snap.is_armed is True
        assert snap.last_heartbeat_at is not None

    def test_heartbeat_unarmed(self):
        client = _client_no_connect()
        hb = _make_msg(MSG_HEARTBEAT, _sysid=7, custom_mode=5, base_mode=0x01)
        client._handle_message(hb)
        snap = client.get_snapshot(7)
        assert snap.is_armed is False

    def test_telemetry_callback_called(self):
        client = _client_no_connect()
        received: list[DroneSnapshot] = []
        client.add_telemetry_callback(received.append)

        hb = _make_msg(MSG_HEARTBEAT, _sysid=3, custom_mode=0, base_mode=0x00)
        client._handle_message(hb)
        assert len(received) == 1
        assert received[0].sysid == 3

    def test_multiple_heartbeats_update_last_seen(self):
        client = _client_no_connect()
        hb = _make_msg(MSG_HEARTBEAT, _sysid=2, custom_mode=0, base_mode=0)
        client._handle_message(hb)
        t1 = client.get_snapshot(2).last_heartbeat_at
        time.sleep(0.01)
        client._handle_message(hb)
        t2 = client.get_snapshot(2).last_heartbeat_at
        assert t2 >= t1


# ── Battery parsing ───────────────────────────────────────────────────────────

class TestBattery:
    def test_sys_status_battery(self):
        client = _client_no_connect()
        # Pre-create snapshot so battery can attach
        client._handle_message(_make_msg(MSG_HEARTBEAT, _sysid=1, custom_mode=0, base_mode=0))
        batt = _make_msg(MSG_SYS_STATUS, _sysid=1, battery_remaining=72)
        client._handle_message(batt)
        assert client.get_snapshot(1).battery_pct == 72.0

    def test_battery_status_message(self):
        client = _client_no_connect()
        client._handle_message(_make_msg(MSG_HEARTBEAT, _sysid=4, custom_mode=0, base_mode=0))
        batt = _make_msg(MSG_BATTERY_STATUS, _sysid=4, battery_remaining=55)
        client._handle_message(batt)
        assert client.get_snapshot(4).battery_pct == 55.0

    def test_unknown_battery_ignored(self):
        client = _client_no_connect()
        client._handle_message(_make_msg(MSG_HEARTBEAT, _sysid=6, custom_mode=0, base_mode=0))
        batt = _make_msg(MSG_SYS_STATUS, _sysid=6, battery_remaining=-1)
        client._handle_message(batt)
        assert client.get_snapshot(6).battery_pct is None


# ── COMMAND_ACK routing ───────────────────────────────────────────────────────

class TestCommandAck:
    def test_ack_satisfies_waiter(self):
        client = _client_no_connect()
        waiter = AckWaiter(command=176)
        with client._lock:
            client._ack_waiters[176] = waiter

        ack = _make_msg(MSG_COMMAND_ACK, _sysid=1, command=176, result=MAV_RESULT_ACCEPTED)
        client._handle_message(ack)
        assert waiter.result == MAV_RESULT_ACCEPTED

    def test_unmatched_ack_does_not_crash(self):
        client = _client_no_connect()
        ack = _make_msg(MSG_COMMAND_ACK, _sysid=1, command=99, result=MAV_RESULT_ACCEPTED)
        client._handle_message(ack)  # must not raise

    def test_ack_denied_returns_false(self):
        """_send_with_retry should return False on explicit DENIED."""
        client = _client_no_connect()

        # Schedule a DENIED ack to arrive shortly after the send
        def _deliver_ack(cmd, result):
            time.sleep(0.05)
            ack = _make_msg(MSG_COMMAND_ACK, _sysid=1, command=cmd, result=result)
            client._handle_message(ack)

        threading.Thread(
            target=_deliver_ack, args=(176, MAV_RESULT_DENIED), daemon=True
        ).start()

        ok = client._send_with_retry(
            sysid=1, command=176, params=(1, 11, 0, 0, 0, 0, 0),
            ack_timeout=0.5, retries=1,
        )
        assert ok is False

    def test_ack_accepted_returns_true(self):
        client = _client_no_connect()

        def _deliver(cmd, result):
            time.sleep(0.03)
            ack = _make_msg(MSG_COMMAND_ACK, _sysid=1, command=cmd, result=result)
            client._handle_message(ack)

        threading.Thread(target=_deliver, args=(176, MAV_RESULT_ACCEPTED), daemon=True).start()

        ok = client._send_with_retry(
            sysid=1, command=176, params=(1, 11, 0, 0, 0, 0, 0),
            ack_timeout=0.5, retries=1,
        )
        assert ok is True

    def test_ack_in_progress_returns_true(self):
        client = _client_no_connect()

        def _deliver(cmd, result):
            time.sleep(0.03)
            ack = _make_msg(MSG_COMMAND_ACK, _sysid=1, command=cmd, result=result)
            client._handle_message(ack)

        threading.Thread(target=_deliver, args=(176, MAV_RESULT_IN_PROGRESS), daemon=True).start()

        ok = client._send_with_retry(
            sysid=1, command=176, params=(1, 11, 0, 0, 0, 0, 0),
            ack_timeout=0.5, retries=1,
        )
        assert ok is True

    def test_no_ack_timeout_retries(self):
        """With no ACK arriving, retries exhaust and return False."""
        client = _client_no_connect()
        ok = client._send_with_retry(
            sysid=1, command=176, params=(1, 11, 0, 0, 0, 0, 0),
            ack_timeout=0.05, retries=2,
        )
        assert ok is False
