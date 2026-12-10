# FireRadar — Hardware Bridge
# SPDX-License-Identifier: AGPL-3.0-only
"""
Voronoi sector computation helper.

This module does NOT contain the PostGIS logic — the actual ST_VoronoiPolygons
call lives in the API's `/drones/voronoi-sectors` endpoint (single source of
truth).  This file provides the bridge-side data structure and the HTTP call
to fetch the computed sectors.

Covered edge cases (handled server-side by the SQL endpoint):
  - 0 or 1 input points     → empty FeatureCollection (no sectors)
  - 2 points                → two half-plane sectors
  - collinear points        → Voronoi degenerates to strips; PostGIS handles it
  - points outside Bulgaria → clipped to empty by ST_Intersection with boundary
  - duplicate points        → deduplicated before ST_VoronoiPolygons
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Optional

import httpx

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class DroneTarget:
    drone_id: int
    sysid: int
    lat: float
    lon: float


@dataclass(frozen=True)
class VoronoiSector:
    drone_id: int
    sysid: int
    geojson: dict  # GeoJSON Feature


def fetch_voronoi_sectors(
    targets: list[DroneTarget],
    api_base_url: str,
    service_token: str,
    timeout: float = 10.0,
) -> list[VoronoiSector]:
    """
    Request Voronoi sector assignment from the API.

    Sends a POST to /drones/voronoi-sectors with the drone positions and
    the target point(s).  Returns a list of VoronoiSector objects, one per
    input drone.

    Returns an empty list on any error so the caller can decide whether to
    fall back to a simpler assignment strategy.
    """
    if not targets:
        return []

    payload = {
        "drones": [
            {"drone_id": t.drone_id, "sysid": t.sysid, "lat": t.lat, "lon": t.lon}
            for t in targets
        ]
    }
    headers = {
        "Authorization": f"Bearer {service_token}",
        "Content-Type": "application/json",
    }
    try:
        with httpx.Client(timeout=timeout) as client:
            resp = client.post(
                f"{api_base_url.rstrip('/')}/drones/voronoi-sectors",
                json=payload,
                headers=headers,
            )
            resp.raise_for_status()
            fc = resp.json()
    except Exception as exc:
        logger.error("Failed to fetch Voronoi sectors from API: %s", exc)
        return []

    sectors: list[VoronoiSector] = []
    for feature in fc.get("features", []):
        props = feature.get("properties", {})
        drone_id = props.get("drone_id")
        sysid    = props.get("sysid")
        if drone_id is None or sysid is None:
            continue
        sectors.append(VoronoiSector(
            drone_id=int(drone_id),
            sysid=int(sysid),
            geojson=feature,
        ))
    return sectors
