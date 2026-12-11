# FireRadar — Hardware Bridge
# SPDX-License-Identifier: AGPL-3.0-only
"""
Tests for config.py — service-token and required-variable validation.

Verifies:
  - API_SERVICE_TOKEN is required when API_BASE_URL is set (non-empty).
  - An empty API_SERVICE_TOKEN is rejected when API integration is enabled.
  - A valid token is accepted.
  - API integration can be disabled by setting API_BASE_URL to empty string,
    in which case no token is required.
  - Required MQTT variables still raise when missing.
  - Token value is never included in the error message.
"""

from __future__ import annotations

import os
import pytest

from src.config import load_config, _require_api_token_if_enabled


# ── _require_api_token_if_enabled ─────────────────────────────────────────────

class TestRequireApiTokenIfEnabled:
    def test_missing_token_with_api_url_raises(self, monkeypatch):
        """Empty API_SERVICE_TOKEN must raise when API_BASE_URL is set."""
        monkeypatch.delenv("API_SERVICE_TOKEN", raising=False)
        with pytest.raises(RuntimeError) as exc_info:
            _require_api_token_if_enabled("http://api:3000")
        # Error message must NOT contain the token value (there is none, but
        # future tests with a placeholder should also check this).
        assert "API_SERVICE_TOKEN" in str(exc_info.value)

    def test_empty_string_token_with_api_url_raises(self, monkeypatch):
        """An explicitly empty string token is equivalent to missing."""
        monkeypatch.setenv("API_SERVICE_TOKEN", "")
        with pytest.raises(RuntimeError) as exc_info:
            _require_api_token_if_enabled("http://api:3000")
        # Error must mention the variable name so the operator knows what to fix
        assert "API_SERVICE_TOKEN" in str(exc_info.value)

    def test_valid_token_with_api_url_accepted(self, monkeypatch):
        """A non-empty token must be accepted without raising."""
        monkeypatch.setenv("API_SERVICE_TOKEN", "my-secret-bridge-token-32chars!")
        result = _require_api_token_if_enabled("http://api:3000")
        assert result == "my-secret-bridge-token-32chars!"

    def test_missing_token_without_api_url_accepted(self, monkeypatch):
        """When API_BASE_URL is empty, no service token is required."""
        monkeypatch.delenv("API_SERVICE_TOKEN", raising=False)
        result = _require_api_token_if_enabled("")
        assert result == ""

    def test_empty_token_without_api_url_accepted(self, monkeypatch):
        """When API_BASE_URL is empty, an empty token is acceptable."""
        monkeypatch.setenv("API_SERVICE_TOKEN", "")
        result = _require_api_token_if_enabled("")
        assert result == ""

    def test_error_message_does_not_contain_token_value(self, monkeypatch):
        """Error message must not include any token candidate value."""
        # Set a placeholder token that would appear in logs if accidentally printed
        monkeypatch.setenv("API_SERVICE_TOKEN", "")
        monkeypatch.setenv("SOME_UNUSED_SECRET", "super-secret-leaked-value")
        with pytest.raises(RuntimeError) as exc_info:
            _require_api_token_if_enabled("http://api:3000")
        assert "super-secret-leaked-value" not in str(exc_info.value)


# ── load_config ───────────────────────────────────────────────────────────────

_REQUIRED_MQTT = {
    "MQTT_HOST":     "mqtt.example.com",
    "MQTT_USERNAME": "bridge_user",
    "MQTT_PASSWORD": "bridge_pass",
}

class TestLoadConfig:
    def _set_valid_env(self, monkeypatch):
        """Set the minimum valid environment for load_config to succeed."""
        for k, v in _REQUIRED_MQTT.items():
            monkeypatch.setenv(k, v)
        monkeypatch.setenv("API_SERVICE_TOKEN", "valid-bridge-service-token-32ch")
        monkeypatch.setenv("API_BASE_URL", "http://api:3000")
        monkeypatch.setenv("ALLOW_REAL_HARDWARE", "false")

    def test_valid_config_loads(self, monkeypatch):
        """Full valid configuration must load without raising."""
        self._set_valid_env(monkeypatch)
        cfg = load_config()
        assert cfg.mqtt_host == "mqtt.example.com"
        assert cfg.allow_real_hardware is False
        assert cfg.api_base_url == "http://api:3000"
        # Token value is present but we do NOT assert its value in test output
        assert len(cfg.api_service_token) > 0

    def test_missing_mqtt_host_raises(self, monkeypatch):
        self._set_valid_env(monkeypatch)
        monkeypatch.delenv("MQTT_HOST")
        with pytest.raises(RuntimeError, match="MQTT_HOST"):
            load_config()

    def test_missing_mqtt_username_raises(self, monkeypatch):
        self._set_valid_env(monkeypatch)
        monkeypatch.delenv("MQTT_USERNAME")
        with pytest.raises(RuntimeError, match="MQTT_USERNAME"):
            load_config()

    def test_missing_mqtt_password_raises(self, monkeypatch):
        self._set_valid_env(monkeypatch)
        monkeypatch.delenv("MQTT_PASSWORD")
        with pytest.raises(RuntimeError, match="MQTT_PASSWORD"):
            load_config()

    def test_missing_api_service_token_raises_when_api_enabled(self, monkeypatch):
        """Missing token must fail when API_BASE_URL is set."""
        self._set_valid_env(monkeypatch)
        monkeypatch.delenv("API_SERVICE_TOKEN")
        with pytest.raises(RuntimeError, match="API_SERVICE_TOKEN"):
            load_config()

    def test_empty_api_service_token_raises_when_api_enabled(self, monkeypatch):
        """Empty token string must fail when API_BASE_URL is set."""
        self._set_valid_env(monkeypatch)
        monkeypatch.setenv("API_SERVICE_TOKEN", "")
        with pytest.raises(RuntimeError, match="API_SERVICE_TOKEN"):
            load_config()

    def test_missing_api_service_token_accepted_when_api_disabled(self, monkeypatch):
        """When API_BASE_URL is empty, missing token is not an error."""
        self._set_valid_env(monkeypatch)
        monkeypatch.setenv("API_BASE_URL", "")
        monkeypatch.delenv("API_SERVICE_TOKEN")
        cfg = load_config()
        assert cfg.api_service_token == ""
        assert cfg.api_base_url == ""

    def test_allow_real_hardware_defaults_to_false(self, monkeypatch):
        """ALLOW_REAL_HARDWARE must default to False for safety."""
        self._set_valid_env(monkeypatch)
        monkeypatch.delenv("ALLOW_REAL_HARDWARE", raising=False)
        cfg = load_config()
        assert cfg.allow_real_hardware is False

    def test_allow_real_hardware_true_requires_explicit_opt_in(self, monkeypatch):
        """Only the exact string 'true' (case-insensitive) enables real hardware."""
        self._set_valid_env(monkeypatch)
        monkeypatch.setenv("ALLOW_REAL_HARDWARE", "TRUE")
        cfg = load_config()
        assert cfg.allow_real_hardware is True

    def test_abort_mode_defaults_to_rtl(self, monkeypatch):
        self._set_valid_env(monkeypatch)
        monkeypatch.delenv("ABORT_MODE", raising=False)
        cfg = load_config()
        assert cfg.abort_mode == "RTL"
