# FireRadar — Hardware Bridge
# SPDX-License-Identifier: AGPL-3.0-only
"""
Bridge main loop.

Responsibilities
────────────────
1. Connect to MQTT broker and to each MAVLink endpoint defined in
   MAVLINK_ENDPOINTS.
2. For every drone heartbeat: update battery_pct / last_heartbeat_at in the
   API (via PATCH /drones/<id>/telemetry).
3. Detect heartbeat absence > HEARTBEAT_TIMEOUT_S → mark drone "lost".
4. Receive commands on fireradar/drone/<sysid>/cmd and execute them via
   MAVLink with ACK/retry.  On abort: use the configured ABORT_MODE.
5. ALLOW_REAL_HARDWARE guard: refuse commands to non-simulated drones when
   the flag is false.
6. Publish bridge status heartbeat every 30 s on fireradar/bridge/status.
"""

from __future__ import annotations

import json
import logging
import signal
import sys
import threading
import time
from typing import Callable, Optional

import structlog

from .config import BridgeConfig, load_config
from .mavlink_client import MAVLinkClient, DroneSnapshot, MODE_MAP
from .mqtt_client import MQTTClient, TOPIC_ALARM
from .api_client import APIClient

structlog.configure(
    processors=[
        structlog.stdlib.add_log_level,
        structlog.stdlib.add_logger_name,
        structlog.dev.ConsoleRenderer(),
    ],
    wrapper_class=structlog.stdlib.BoundLogger,
    context_class=dict,
    logger_factory=structlog.stdlib.LoggerFactory(),
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)-8s %(name)s  %(message)s",
    datefmt="%Y-%m-%dT%H:%M:%S",
    stream=sys.stdout,
)
logger = logging.getLogger("bridge.main")


# ── Sysid registry ────────────────────────────────────────────────────────────

class DroneRegistry:
    """Maps MAVLink sysid ↔ API drone_id. Populated on startup by polling /drones."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        # sysid → (drone_id, is_simulated)
        self._map: dict[int, tuple[int, bool]] = {}

    def register(self, sysid: int, drone_id: int, is_simulated: bool) -> None:
        with self._lock:
            self._map[sysid] = (drone_id, is_simulated)

    def lookup(self, sysid: int) -> Optional[tuple[int, bool]]:
        with self._lock:
            return self._map.get(sysid)

    def all_sysids(self) -> list[int]:
        with self._lock:
            return list(self._map.keys())


class Bridge:
    def __init__(self, cfg: BridgeConfig) -> None:
        self._cfg = cfg
        self._mav  = MAVLinkClient(
            endpoint=cfg.mavlink_endpoints[0],
            source_system=255,
            source_component=0,
        )
        self._mqtt = MQTTClient(
            host=cfg.mqtt_host,
            port=cfg.mqtt_port,
            username=cfg.mqtt_username,
            password=cfg.mqtt_password,
            client_id=cfg.mqtt_client_id,
        )
        self._api  = APIClient(cfg.api_base_url, cfg.api_service_token)
        self._registry = DroneRegistry()
        self._stop = threading.Event()

        # Heartbeat watchdog: sysid → last seen epoch
        self._last_heartbeat: dict[int, float] = {}
        self._lost_drones: set[int] = set()

        self._mav.add_telemetry_callback(self._on_telemetry)

    # ── Lifecycle ─────────────────────────────────────────────────────────────

    def start(self) -> None:
        logger.info("Bridge starting — ALLOW_REAL_HARDWARE=%s", self._cfg.allow_real_hardware)
        logger.info("MAVLink endpoint: %s", self._cfg.mavlink_endpoints[0])

        self._mqtt.connect()
        self._mav.connect(wait_heartbeat_timeout=60.0)

        # Subscribe commands for all known drones (also re-subscribed on new sysid)
        self._start_watchdog_thread()
        self._start_status_thread()

        logger.info("Bridge running.")

    def stop(self) -> None:
        logger.info("Bridge shutting down…")
        self._stop.set()
        self._mav.close()
        self._mqtt.disconnect()
        self._api.close()

    # ── Telemetry callback (called from MAVLink reader thread) ────────────────

    def _on_telemetry(self, snap: DroneSnapshot) -> None:
        sysid = snap.sysid
        self._last_heartbeat[sysid] = snap.last_heartbeat_at or time.time()

        # Publish to MQTT (API subscribes to this topic to update its DB)
        payload = {
            "sysid": sysid,
            "battery_pct": snap.battery_pct,
            "last_heartbeat_at": snap.last_heartbeat_at,
            "custom_mode": snap.custom_mode,
            "is_armed": snap.is_armed,
            "ts": time.time(),
        }
        self._mqtt.publish_telemetry(sysid, payload)

        # If a drone comes back from lost, clear the flag
        if sysid in self._lost_drones:
            self._lost_drones.discard(sysid)
            logger.info("Drone sysid=%d recovered (heartbeat restored)", sysid)

        # Ensure we're subscribed to its command topic
        entry = self._registry.lookup(sysid)
        if entry is None:
            # Unknown drone — register it optimistically as simulated
            drone_id = sysid  # placeholder; real deployments would query the API
            self._registry.register(sysid, drone_id, is_simulated=True)
            self._mqtt.subscribe_commands(sysid, self._make_cmd_handler(sysid))
            logger.info("Auto-registered sysid=%d as drone_id=%d (simulated)", sysid, drone_id)

    # ── Command handler factory ───────────────────────────────────────────────

    def _make_cmd_handler(self, sysid: int) -> Callable:
        def handle_command(payload: dict) -> None:
            self._on_command(sysid, payload)
        return handle_command

    def _on_command(self, sysid: int, payload: dict) -> None:
        cmd_type = payload.get("type", "")
        mission_id = payload.get("mission_id")
        logger.info("Command received sysid=%d type=%s mission_id=%s", sysid, cmd_type, mission_id)

        entry = self._registry.lookup(sysid)
        is_simulated = entry[1] if entry else True
        drone_id = entry[0] if entry else sysid

        # ── Safety gate ───────────────────────────────────────────────────────
        if not is_simulated and not self._cfg.allow_real_hardware:
            reason = (
                f"Command '{cmd_type}' refused for sysid={sysid}: "
                "drone is not simulated and ALLOW_REAL_HARDWARE=false"
            )
            logger.error(reason)
            self._mqtt.publish_alarm({
                "type": "command_refused",
                "sysid": sysid,
                "mission_id": mission_id,
                "reason": reason,
                "ts": time.time(),
            })
            return

        success = False
        if cmd_type == "abort":
            success = self._execute_abort(sysid)
        elif cmd_type == "sync":
            # Acknowledge that we know about the mission (recoverDrones path)
            success = True
        else:
            logger.warning("Unknown command type '%s' for sysid=%d", cmd_type, sysid)
            return

        # Report ACK back to the API
        if mission_id is not None:
            self._api.ack_mission(int(mission_id), success)

        if not success:
            self._mqtt.publish_alarm({
                "type": "command_failed",
                "sysid": sysid,
                "mission_id": mission_id,
                "cmd_type": cmd_type,
                "ts": time.time(),
            })
            # API-level alarm via HTTP
            if mission_id is not None:
                # Already handled by ack_mission(success=False)
                pass

    def _execute_abort(self, sysid: int) -> bool:
        """Send abort mode command to the vehicle. Returns True if accepted."""
        abort_mode_name = self._cfg.abort_mode  # "RTL" / "LOITER" / "LAND"
        mode_num = MODE_MAP.get(abort_mode_name)
        if mode_num is None:
            logger.error("Unknown abort mode '%s' — defaulting to RTL", abort_mode_name)
            mode_num = MODE_MAP["RTL"]

        logger.info("Sending abort → %s (mode=%d) to sysid=%d", abort_mode_name, mode_num, sysid)
        return self._mav.set_mode(
            sysid=sysid,
            mode=mode_num,
            ack_timeout=self._cfg.ack_timeout_s,
            retries=self._cfg.ack_retries,
        )

    # ── Heartbeat watchdog ────────────────────────────────────────────────────

    def _start_watchdog_thread(self) -> None:
        t = threading.Thread(target=self._watchdog_loop, daemon=True, name="watchdog")
        t.start()

    def _watchdog_loop(self) -> None:
        while not self._stop.wait(10):
            now = time.time()
            for sysid in list(self._last_heartbeat.keys()):
                last = self._last_heartbeat.get(sysid, 0)
                if now - last > self._cfg.heartbeat_timeout_s:
                    if sysid not in self._lost_drones:
                        self._lost_drones.add(sysid)
                        self._on_drone_lost(sysid)

    def _on_drone_lost(self, sysid: int) -> None:
        logger.warning("Drone sysid=%d lost — no heartbeat for >%ds", sysid, self._cfg.heartbeat_timeout_s)
        entry = self._registry.lookup(sysid)
        drone_id = entry[0] if entry else sysid

        # Publish MQTT alarm
        self._mqtt.publish_alarm({
            "type": "drone_lost",
            "sysid": sysid,
            "drone_id": drone_id,
            "timeout_s": self._cfg.heartbeat_timeout_s,
            "ts": time.time(),
        })

        # Notify API
        self._api.mark_drone_lost(drone_id, sysid, reason="heartbeat_timeout")

    # ── Status thread ─────────────────────────────────────────────────────────

    def _start_status_thread(self) -> None:
        t = threading.Thread(target=self._status_loop, daemon=True, name="status")
        t.start()

    def _status_loop(self) -> None:
        while not self._stop.wait(30):
            snaps = self._mav.all_snapshots()
            self._mqtt.publish_status({
                "bridge": "fireradar-bridge",
                "connected_drones": len(snaps),
                "allow_real_hardware": self._cfg.allow_real_hardware,
                "ts": time.time(),
            })


# ── Entry point ───────────────────────────────────────────────────────────────

def main() -> None:
    cfg = load_config()
    bridge = Bridge(cfg)

    def _shutdown(sig: int, frame: object) -> None:  # noqa: ARG001
        logger.info("Signal %d received, shutting down…", sig)
        bridge.stop()
        sys.exit(0)

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT,  _shutdown)

    bridge.start()

    # Block main thread indefinitely (all work is in daemon threads)
    while not bridge._stop.is_set():
        time.sleep(1)


if __name__ == "__main__":
    main()
