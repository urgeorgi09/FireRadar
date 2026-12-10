# FireRadar — Hardware Bridge
# SPDX-License-Identifier: AGPL-3.0-only
"""
Tests for voronoi.py — edge-case handling.

The actual PostGIS computation lives in the API; here we test:
  - correct serialisation of the HTTP request payload for each edge case
  - graceful degradation when the API returns an error
  - correct parsing of a valid API response into VoronoiSector objects
"""

from __future__ import annotations

import json

import pytest
import respx
import httpx

from src.voronoi import DroneTarget, VoronoiSector, fetch_voronoi_sectors

API_URL = "http://test-api:3000"
TOKEN   = "test-token"
ENDPOINT = f"{API_URL}/drones/voronoi-sectors"


def _target(drone_id: int, lat: float = 42.7, lon: float = 23.3) -> DroneTarget:
    return DroneTarget(drone_id=drone_id, sysid=drone_id * 10, lat=lat, lon=lon)


# ── 0 input points ────────────────────────────────────────────────────────────

def test_zero_targets_returns_empty():
    result = fetch_voronoi_sectors([], API_URL, TOKEN)
    assert result == []


# ── API error → empty list, no crash ─────────────────────────────────────────

@respx.mock
def test_api_transport_error_returns_empty():
    respx.post(ENDPOINT).mock(side_effect=httpx.ConnectError("refused"))
    result = fetch_voronoi_sectors([_target(1)], API_URL, TOKEN)
    assert result == []


@respx.mock
def test_api_500_returns_empty():
    respx.post(ENDPOINT).mock(return_value=httpx.Response(500, text="server error"))
    result = fetch_voronoi_sectors([_target(1)], API_URL, TOKEN)
    assert result == []


# ── 1 target (edge case: single-drone assignment) ─────────────────────────────

@respx.mock
def test_single_drone_request_shape():
    captured: dict = {}

    def capture(request: httpx.Request) -> httpx.Response:
        captured["body"] = json.loads(request.content)
        return httpx.Response(200, json={
            "type": "FeatureCollection",
            "features": [
                {
                    "type": "Feature",
                    "geometry": {"type": "Polygon", "coordinates": [[]]},
                    "properties": {"drone_id": 1, "sysid": 10},
                }
            ],
        })

    respx.post(ENDPOINT).mock(side_effect=capture)
    result = fetch_voronoi_sectors([_target(1)], API_URL, TOKEN)

    assert len(captured["body"]["drones"]) == 1
    assert captured["body"]["drones"][0]["drone_id"] == 1
    assert len(result) == 1
    assert result[0].drone_id == 1
    assert result[0].sysid == 10


# ── 2 targets ─────────────────────────────────────────────────────────────────

@respx.mock
def test_two_drones_request_shape():
    respx.post(ENDPOINT).mock(return_value=httpx.Response(200, json={
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "geometry": {"type": "Polygon", "coordinates": [[]]},
                "properties": {"drone_id": 1, "sysid": 10},
            },
            {
                "type": "Feature",
                "geometry": {"type": "Polygon", "coordinates": [[]]},
                "properties": {"drone_id": 2, "sysid": 20},
            },
        ],
    }))
    result = fetch_voronoi_sectors([_target(1), _target(2)], API_URL, TOKEN)
    assert len(result) == 2
    assert {s.drone_id for s in result} == {1, 2}


# ── Collinear targets — API still returns features (trust the server) ─────────

@respx.mock
def test_collinear_targets_accepted():
    targets = [
        DroneTarget(drone_id=i, sysid=i * 10, lat=42.0 + i * 0.01, lon=23.0)
        for i in range(1, 4)
    ]
    respx.post(ENDPOINT).mock(return_value=httpx.Response(200, json={
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "geometry": {"type": "Polygon", "coordinates": [[]]},
                "properties": {"drone_id": i, "sysid": i * 10},
            }
            for i in range(1, 4)
        ],
    }))
    result = fetch_voronoi_sectors(targets, API_URL, TOKEN)
    assert len(result) == 3


# ── Features missing drone_id or sysid are skipped ───────────────────────────

@respx.mock
def test_missing_properties_skipped():
    respx.post(ENDPOINT).mock(return_value=httpx.Response(200, json={
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "geometry": {"type": "Polygon", "coordinates": [[]]},
                "properties": {},  # missing drone_id and sysid
            },
            {
                "type": "Feature",
                "geometry": {"type": "Polygon", "coordinates": [[]]},
                "properties": {"drone_id": 2, "sysid": 20},
            },
        ],
    }))
    result = fetch_voronoi_sectors([_target(1), _target(2)], API_URL, TOKEN)
    assert len(result) == 1
    assert result[0].drone_id == 2


# ── Authorization header is forwarded ─────────────────────────────────────────

@respx.mock
def test_auth_header_sent():
    captured_headers: dict = {}

    def capture(request: httpx.Request) -> httpx.Response:
        captured_headers["auth"] = request.headers.get("authorization", "")
        return httpx.Response(200, json={"type": "FeatureCollection", "features": []})

    respx.post(ENDPOINT).mock(side_effect=capture)
    fetch_voronoi_sectors([_target(1)], API_URL, TOKEN)
    assert captured_headers["auth"] == f"Bearer {TOKEN}"
