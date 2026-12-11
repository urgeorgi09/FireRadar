# FireRadar — Hardware Bridge
# SPDX-License-Identifier: AGPL-3.0-only
"""
HTTP/WS client for the FireRadar API.

The bridge is on the mqtt_internal Docker network only — it cannot reach the
API's internal DB port. Communication goes through the API's HTTP REST
endpoints using a service token (passed as Authorization: Bearer <token>).

Currently used calls:
  PATCH /drones/<drone_id>/telemetry  — update battery_pct + last_heartbeat_at
  POST  /drones/<drone_id>/lost       — mark drone as "lost" (no heartbeat)
  POST  /drones/missions/<id>/ack     — record bridge ACK for a mission command

If API_BASE_URL is not reachable the client logs errors but does not crash.
"""

from __future__ import annotations

import logging
import time
from typing import Optional

import httpx

logger = logging.getLogger(__name__)

_DEFAULT_TIMEOUT = 8.0
_MAX_RETRIES = 2


class APIClient:
    """
    Thin synchronous HTTP client around the FireRadar API.
    Uses httpx for connection pooling and retry-on-transient-error.
    """

    def __init__(self, base_url: str, service_token: str) -> None:
        self._base = base_url.rstrip("/")
        self._headers = {
            "Authorization": f"Bearer {service_token}",
            "Content-Type": "application/json",
        }
        self._client = httpx.Client(
            base_url=self._base,
            headers=self._headers,
            timeout=_DEFAULT_TIMEOUT,
        )

    def close(self) -> None:
        self._client.close()

    # ── Drone telemetry ───────────────────────────────────────────────────────

    def patch_telemetry(
        self,
        drone_id: int,
        battery_pct: Optional[float],
        last_heartbeat_at: Optional[float],
    ) -> bool:
        """
        PATCH /drones/<drone_id>/telemetry
        Returns True on success.
        A 409 would mean the telemetry was already applied with a newer timestamp;
        treat it as success (idempotent update).
        """
        body: dict = {}
        if battery_pct is not None:
            body["battery_pct"] = round(battery_pct, 1)
        if last_heartbeat_at is not None:
            body["last_heartbeat_at"] = last_heartbeat_at
        return self._post_with_retry(
            f"/drones/{drone_id}/telemetry",
            body,
            method="PATCH",
            treat_409_as_success=True,
        )

    def mark_drone_lost(self, drone_id: int, sysid: int, reason: str = "heartbeat_timeout") -> bool:
        """
        POST /drones/<drone_id>/lost — signals that this drone stopped sending heartbeats.
        Returns True on success.
        A 409 here means the drone was already marked lost (idempotent).
        """
        return self._post_with_retry(
            f"/drones/{drone_id}/lost",
            {"sysid": sysid, "reason": reason},
            treat_409_as_success=True,
        )

    def ack_mission(self, mission_id: int, success: bool, detail: str = "") -> bool:
        """
        POST /drones/missions/<mission_id>/bridge-ack
        Returns True on success.

        409 semantics:
          - success=True: a duplicate ACK for an already-acknowledged mission is
            idempotent — treat 409 as success.
          - success=False: a failed-mission report is not idempotent; a 409 means
            the API's state machine refused the transition. Return False so the
            caller knows the failure was not recorded.
        """
        return self._post_with_retry(
            f"/drones/missions/{mission_id}/bridge-ack",
            {"success": success, "detail": detail},
            treat_409_as_success=success,  # only treat 409 as success for positive ACKs
        )

    # ── Internal ──────────────────────────────────────────────────────────────

    def _post_with_retry(
        self,
        path: str,
        body: dict,
        method: str = "POST",
        retries: int = _MAX_RETRIES,
        treat_409_as_success: bool = False,
    ) -> bool:
        for attempt in range(1, retries + 1):
            try:
                fn = self._client.post if method == "POST" else self._client.patch
                resp = fn(path, json=body)
                if resp.status_code < 300:
                    return True
                if resp.status_code == 409:
                    if treat_409_as_success:
                        # Idempotent conflict: the resource is already in the
                        # desired state (e.g. duplicate mission acknowledgement).
                        logger.info("API %s %s returned 409 (idempotent — treated as success)", method, path)
                        return True
                    else:
                        # Non-idempotent conflict: a 409 means the operation
                        # was not applied (e.g. state machine refused a transition).
                        # Log it and return False so the caller can handle it.
                        logger.warning(
                            "API %s %s → 409 (conflict — operation was not applied): %s",
                            method, path, resp.text[:200],
                        )
                        return False
                logger.warning(
                    "API %s %s → %d (attempt %d/%d): %s",
                    method, path, resp.status_code, attempt, retries, resp.text[:200],
                )
            except httpx.TransportError as exc:
                logger.warning(
                    "API %s %s transport error (attempt %d/%d): %s",
                    method, path, attempt, retries, exc,
                )
            if attempt < retries:
                time.sleep(0.5 * attempt)
        return False
