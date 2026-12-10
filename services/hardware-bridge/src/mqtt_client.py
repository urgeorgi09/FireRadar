# FireRadar — Hardware Bridge
# SPDX-License-Identifier: AGPL-3.0-only
"""
MQTT client wrapper (paho-mqtt v2).

Topic scheme
────────────
  fireradar/drone/<sysid>/cmd        (subscribe — bridge receives commands from API)
  fireradar/drone/<sysid>/telemetry  (publish  — bridge pushes telemetry to API)
  fireradar/bridge/alarm             (publish  — bridge-level alarms, e.g. ACK timeout)
  fireradar/bridge/status            (publish  — periodic bridge heartbeat)

Message format: UTF-8 JSON.

Authentication: username/password passed at connect time.
No external port is exposed; the broker lives on the mqtt_internal Docker network.
"""

from __future__ import annotations

import json
import logging
import time
from typing import Callable, Optional

import paho.mqtt.client as mqtt

logger = logging.getLogger(__name__)

TOPIC_CMD       = "fireradar/drone/{sysid}/cmd"
TOPIC_TELEMETRY = "fireradar/drone/{sysid}/telemetry"
TOPIC_ALARM     = "fireradar/bridge/alarm"
TOPIC_STATUS    = "fireradar/bridge/status"


class MQTTClient:
    """
    Thin wrapper around paho-mqtt v2.
    Call `connect()` once; then use `publish()` and `subscribe_commands()`.
    """

    def __init__(
        self,
        host: str,
        port: int,
        username: str,
        password: str,
        client_id: str = "fireradar-bridge",
    ) -> None:
        self._host = host
        self._port = port
        self._client_id = client_id
        self._client = mqtt.Client(
            client_id=client_id,
            protocol=mqtt.MQTTv5,
            callback_api_version=mqtt.CallbackAPIVersion.VERSION2,
        )
        self._client.username_pw_set(username, password)
        self._client.on_connect    = self._on_connect
        self._client.on_disconnect = self._on_disconnect
        self._client.on_message    = self._on_message
        self._cmd_callbacks: dict[int, Callable[[dict], None]] = {}
        self._connected = False

    # ── Lifecycle ─────────────────────────────────────────────────────────────

    def connect(self, keepalive: int = 60) -> None:
        """Connect to broker and start the network loop in a background thread."""
        self._client.connect(self._host, self._port, keepalive=keepalive)
        self._client.loop_start()
        # Give it a moment to complete the CONNACK handshake
        deadline = time.monotonic() + 10
        while not self._connected and time.monotonic() < deadline:
            time.sleep(0.05)
        if not self._connected:
            raise RuntimeError(f"Could not connect to MQTT broker at {self._host}:{self._port}")

    def disconnect(self) -> None:
        self._client.loop_stop()
        self._client.disconnect()

    # ── Pub / Sub ─────────────────────────────────────────────────────────────

    def publish_telemetry(self, sysid: int, payload: dict) -> None:
        topic = TOPIC_TELEMETRY.format(sysid=sysid)
        self._client.publish(topic, json.dumps(payload), qos=1, retain=False)

    def publish_alarm(self, payload: dict) -> None:
        self._client.publish(TOPIC_ALARM, json.dumps(payload), qos=1, retain=False)

    def publish_status(self, payload: dict) -> None:
        self._client.publish(TOPIC_STATUS, json.dumps(payload), qos=0, retain=True)

    def subscribe_commands(self, sysid: int, callback: Callable[[dict], None]) -> None:
        """
        Subscribe to the command topic for a specific sysid.
        `callback` receives the decoded JSON dict.
        """
        self._cmd_callbacks[sysid] = callback
        topic = TOPIC_CMD.format(sysid=sysid)
        self._client.subscribe(topic, qos=1)
        logger.info("Subscribed to %s", topic)

    def publish_raw(self, topic: str, payload: dict, qos: int = 1) -> None:
        self._client.publish(topic, json.dumps(payload), qos=qos, retain=False)

    # ── paho callbacks ────────────────────────────────────────────────────────

    def _on_connect(self, client: mqtt.Client, userdata: object, flags: object, reason_code: object, properties: object) -> None:  # noqa: ARG002
        if hasattr(reason_code, "value"):
            rc = reason_code.value
        else:
            rc = int(reason_code)

        if rc == 0:
            self._connected = True
            logger.info("MQTT connected to %s:%d", self._host, self._port)
            # Re-subscribe on reconnect
            for sysid, cb in self._cmd_callbacks.items():
                topic = TOPIC_CMD.format(sysid=sysid)
                client.subscribe(topic, qos=1)
                logger.info("Re-subscribed to %s", topic)
        else:
            logger.error("MQTT connection refused: reason_code=%s", reason_code)

    def _on_disconnect(self, client: mqtt.Client, userdata: object, disconnect_flags: object, reason_code: object, properties: object) -> None:  # noqa: ARG002
        self._connected = False
        logger.warning("MQTT disconnected: reason_code=%s — will auto-reconnect", reason_code)

    def _on_message(self, client: mqtt.Client, userdata: object, message: mqtt.MQTTMessage) -> None:  # noqa: ARG002
        topic: str = message.topic
        try:
            payload = json.loads(message.payload.decode())
        except Exception as exc:
            logger.warning("Cannot decode MQTT message on %s: %s", topic, exc)
            return

        # Route to the right sysid callback
        for sysid, cb in self._cmd_callbacks.items():
            if topic == TOPIC_CMD.format(sysid=sysid):
                try:
                    cb(payload)
                except Exception as exc:
                    logger.error("Command callback error for sysid=%d: %s", sysid, exc)
                return

        logger.debug("Unhandled MQTT message on %s", topic)
