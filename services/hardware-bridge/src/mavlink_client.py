# FireRadar — Hardware Bridge
# SPDX-License-Identifier: AGPL-3.0-only
"""
MAVLink client — connects to one SITL/hardware endpoint and exposes:
  - telemetry streaming (battery, heartbeat)
  - command sending with ACK/retry (RTL / LOITER / LAND / mode set)

ArduCopter custom mode numbers (MAV_MODE_FLAG_CUSTOM_MODE_ENABLED = 1):
  STABILIZE=0  ACRO=1  ALT_HOLD=2  AUTO=3  GUIDED=4
  LOITER=5     RTL=11  LAND=9
"""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Optional

from pymavlink import mavutil

logger = logging.getLogger(__name__)

# ArduCopter flight-mode numbers
ARDUPILOT_MODE_RTL    = 11
ARDUPILOT_MODE_LOITER = 5
ARDUPILOT_MODE_LAND   = 9

# Map config string → mode number
MODE_MAP: dict[str, int] = {
    "RTL":    ARDUPILOT_MODE_RTL,
    "LOITER": ARDUPILOT_MODE_LOITER,
    "LAND":   ARDUPILOT_MODE_LAND,
}

# MAVLink message types we care about
MSG_HEARTBEAT        = "HEARTBEAT"
MSG_SYS_STATUS       = "SYS_STATUS"
MSG_BATTERY_STATUS   = "BATTERY_STATUS"
MSG_COMMAND_ACK      = "COMMAND_ACK"
MSG_STATUSTEXT       = "STATUSTEXT"

# MAV_RESULT values
MAV_RESULT_ACCEPTED       = 0
MAV_RESULT_TEMPORARILY_REJECTED = 1
MAV_RESULT_DENIED         = 2
MAV_RESULT_UNSUPPORTED    = 3
MAV_RESULT_FAILED         = 4
MAV_RESULT_IN_PROGRESS    = 5


@dataclass
class DroneSnapshot:
    """Latest known state for a sysid-identified drone."""
    sysid: int
    battery_pct: Optional[float] = None
    last_heartbeat_at: Optional[float] = None  # epoch seconds
    custom_mode: Optional[int] = None
    base_mode: Optional[int] = None
    is_armed: bool = False


class AckWaiter:
    """
    One-shot event to wait for COMMAND_ACK for a specific command.
    Thread-safe.
    """
    def __init__(self, command: int) -> None:
        self.command = command
        self._event = threading.Event()
        self.result: Optional[int] = None

    def satisfy(self, result: int) -> None:
        self.result = result
        self._event.set()

    def wait(self, timeout: float) -> bool:
        return self._event.wait(timeout)


class MAVLinkClient:
    """
    Wraps a pymavlink connection. Runs a background reader thread that:
      1. Updates DroneSnapshot objects (battery, heartbeat).
      2. Delivers COMMAND_ACK to any registered AckWaiter.
      3. Calls registered telemetry callbacks.

    Thread-safe for send_command_long / set_mode.
    """

    def __init__(
        self,
        endpoint: str,
        source_system: int = 255,
        source_component: int = 0,
    ) -> None:
        self._endpoint = endpoint
        self._source_system = source_system
        self._source_component = source_component
        self._conn: Optional[mavutil.mavfile] = None
        self._lock = threading.Lock()
        self._snapshots: dict[int, DroneSnapshot] = {}
        self._ack_waiters: dict[int, AckWaiter] = {}  # command_id → waiter
        self._telemetry_callbacks: list[Callable[[DroneSnapshot], None]] = []
        self._reader_thread: Optional[threading.Thread] = None
        self._stop_event = threading.Event()

    # ── Lifecycle ─────────────────────────────────────────────────────────────

    def connect(self, wait_heartbeat_timeout: float = 30.0) -> None:
        """Connect to the MAVLink endpoint and wait for first heartbeat."""
        logger.info("Connecting to MAVLink endpoint %s", self._endpoint)
        self._conn = mavutil.mavlink_connection(
            self._endpoint,
            source_system=self._source_system,
            source_component=self._source_component,
            autoreconnect=True,
        )
        self._conn.wait_heartbeat(timeout=wait_heartbeat_timeout)
        logger.info(
            "MAVLink heartbeat received — target system=%d component=%d",
            self._conn.target_system,
            self._conn.target_component,
        )
        self._stop_event.clear()
        self._reader_thread = threading.Thread(
            target=self._read_loop, daemon=True, name="mavlink-reader"
        )
        self._reader_thread.start()

    def close(self) -> None:
        self._stop_event.set()
        if self._reader_thread:
            self._reader_thread.join(timeout=5)
        if self._conn:
            try:
                self._conn.close()
            except Exception:
                pass

    # ── Subscription ──────────────────────────────────────────────────────────

    def add_telemetry_callback(self, cb: Callable[[DroneSnapshot], None]) -> None:
        """Register a callback fired on every HEARTBEAT / battery update."""
        self._telemetry_callbacks.append(cb)

    def get_snapshot(self, sysid: int) -> Optional[DroneSnapshot]:
        with self._lock:
            return self._snapshots.get(sysid)

    def all_snapshots(self) -> list[DroneSnapshot]:
        with self._lock:
            return list(self._snapshots.values())

    # ── Commands ──────────────────────────────────────────────────────────────

    def set_mode(self, sysid: int, mode: int, ack_timeout: float = 5.0, retries: int = 3) -> bool:
        """
        Set ArduCopter flight mode (custom mode number).
        Returns True if accepted by the vehicle within the timeout.
        """
        MAV_MODE_FLAG_CUSTOM_MODE_ENABLED = 1
        return self._send_with_retry(
            sysid=sysid,
            command=mavutil.mavlink.MAV_CMD_DO_SET_MODE,
            params=(MAV_MODE_FLAG_CUSTOM_MODE_ENABLED, mode, 0, 0, 0, 0, 0),
            ack_timeout=ack_timeout,
            retries=retries,
        )

    def send_command_long(
        self,
        sysid: int,
        command: int,
        params: tuple[float, ...] = (0, 0, 0, 0, 0, 0, 0),
        ack_timeout: float = 5.0,
        retries: int = 3,
    ) -> bool:
        """
        Send MAV_CMD_* via COMMAND_LONG and wait for COMMAND_ACK.
        Returns True if accepted.
        """
        return self._send_with_retry(
            sysid=sysid,
            command=command,
            params=params,
            ack_timeout=ack_timeout,
            retries=retries,
        )

    # ── Internal ──────────────────────────────────────────────────────────────

    def _send_with_retry(
        self,
        sysid: int,
        command: int,
        params: tuple[float, ...],
        ack_timeout: float,
        retries: int,
    ) -> bool:
        for attempt in range(1, retries + 1):
            waiter = AckWaiter(command)
            with self._lock:
                self._ack_waiters[command] = waiter
            try:
                self._do_send_command_long(sysid, command, params)
            except Exception as exc:
                logger.warning("MAVLink send error (attempt %d/%d): %s", attempt, retries, exc)
                with self._lock:
                    self._ack_waiters.pop(command, None)
                time.sleep(0.5)
                continue

            got_ack = waiter.wait(ack_timeout)
            with self._lock:
                self._ack_waiters.pop(command, None)

            if not got_ack:
                logger.warning(
                    "No COMMAND_ACK for cmd=%d sysid=%d (attempt %d/%d, timeout=%.1fs)",
                    command, sysid, attempt, retries, ack_timeout,
                )
                continue

            if waiter.result == MAV_RESULT_ACCEPTED:
                logger.info("Command %d accepted by sysid=%d", command, sysid)
                return True
            if waiter.result == MAV_RESULT_IN_PROGRESS:
                # Vehicle accepted but is still executing — treat as success
                logger.info("Command %d in-progress on sysid=%d", command, sysid)
                return True

            logger.warning(
                "Command %d rejected by sysid=%d: MAV_RESULT=%d",
                command, sysid, waiter.result,
            )
            return False  # Explicit rejection; no point retrying

        logger.error("Command %d to sysid=%d failed after %d attempts", command, sysid, retries)
        return False

    def _do_send_command_long(self, sysid: int, command: int, params: tuple[float, ...]) -> None:
        assert self._conn is not None
        p = list(params) + [0.0] * (7 - len(params))
        self._conn.mav.command_long_send(
            sysid,           # target_system
            1,               # target_component (1 = autopilot)
            command,         # command
            0,               # confirmation
            p[0], p[1], p[2], p[3], p[4], p[5], p[6],
        )

    def _read_loop(self) -> None:
        """Background thread: reads MAVLink messages until stop_event is set."""
        while not self._stop_event.is_set():
            if self._conn is None:
                time.sleep(0.1)
                continue
            try:
                msg = self._conn.recv_match(blocking=True, timeout=1.0)
            except Exception as exc:
                logger.debug("MAVLink recv error: %s", exc)
                time.sleep(0.1)
                continue
            if msg is None:
                continue
            self._handle_message(msg)

    def _handle_message(self, msg: object) -> None:
        msg_type = msg.get_type()  # type: ignore[attr-defined]
        sysid: int = getattr(msg, "_header", None) and msg._header.srcSystem or getattr(msg, "get_srcSystem", lambda: 0)()  # type: ignore[union-attr]

        if msg_type == MSG_HEARTBEAT:
            self._on_heartbeat(sysid, msg)
        elif msg_type in (MSG_SYS_STATUS, MSG_BATTERY_STATUS):
            self._on_battery(sysid, msg_type, msg)
        elif msg_type == MSG_COMMAND_ACK:
            self._on_command_ack(msg)
        elif msg_type == MSG_STATUSTEXT:
            logger.debug("STATUSTEXT sysid=%d: %s", sysid, getattr(msg, "text", ""))

    def _on_heartbeat(self, sysid: int, msg: object) -> None:
        now = time.time()
        with self._lock:
            snap = self._snapshots.setdefault(sysid, DroneSnapshot(sysid=sysid))
            snap.last_heartbeat_at = now
            snap.custom_mode = getattr(msg, "custom_mode", None)
            snap.base_mode = getattr(msg, "base_mode", None)
            # MAVLink base_mode bit 7 (0x80) = MAV_MODE_FLAG_SAFETY_ARMED
            snap.is_armed = bool((snap.base_mode or 0) & 0x80)
            snap_copy = DroneSnapshot(
                sysid=snap.sysid,
                battery_pct=snap.battery_pct,
                last_heartbeat_at=snap.last_heartbeat_at,
                custom_mode=snap.custom_mode,
                base_mode=snap.base_mode,
                is_armed=snap.is_armed,
            )

        for cb in self._telemetry_callbacks:
            try:
                cb(snap_copy)
            except Exception as exc:
                logger.warning("Telemetry callback error: %s", exc)

    def _on_battery(self, sysid: int, msg_type: str, msg: object) -> None:
        pct: Optional[float] = None
        if msg_type == MSG_SYS_STATUS:
            # battery_remaining: 0-100 %; -1 = unknown
            raw = getattr(msg, "battery_remaining", -1)
            if raw >= 0:
                pct = float(raw)
        elif msg_type == MSG_BATTERY_STATUS:
            # battery_remaining: 0-100 %; -1 = unknown
            raw = getattr(msg, "battery_remaining", -1)
            if raw >= 0:
                pct = float(raw)

        if pct is None:
            return
        with self._lock:
            snap = self._snapshots.setdefault(sysid, DroneSnapshot(sysid=sysid))
            snap.battery_pct = pct

    def _on_command_ack(self, msg: object) -> None:
        command: int = getattr(msg, "command", -1)
        result: int = getattr(msg, "result", -1)
        with self._lock:
            waiter = self._ack_waiters.get(command)
        if waiter:
            waiter.satisfy(result)
        else:
            logger.debug("Unexpected COMMAND_ACK for cmd=%d result=%d", command, result)
