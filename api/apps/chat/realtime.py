"""
Centrifugo v6 HTTP API client for realtime publishing and presence queries.

Replaces Django Channels' Redis channel layer with direct HTTP calls to the
co-located (or docker-compose) Centrifugo server.
"""

from __future__ import annotations

import logging
from collections.abc import Iterable
from typing import Any

import requests
from django.conf import settings

logger = logging.getLogger(__name__)

_HTTP_TIMEOUT_SECONDS = 2.0
_session = requests.Session()

GLOBAL_PRESENCE_CHANNEL = "global:presence"


def room_channel(room_id: int | str) -> str:
    return f"chat:room_{room_id}"


def user_channel(user_id: int | str) -> str:
    return f"personal:user#{user_id}"


def is_enabled() -> bool:
    return bool(getattr(settings, "CENTRIFUGO_ENABLED", True))


def _api_call(endpoint_path: str, payload: dict[str, Any]) -> dict[str, Any] | None:
    """Send a JSON POST request to Centrifugo's HTTP API (fail-open)."""
    if not is_enabled():
        return None

    api_url = getattr(settings, "CENTRIFUGO_API_URL", "http://127.0.0.1:8001/api")
    api_key = getattr(settings, "CENTRIFUGO_API_KEY", "")
    if not api_url or not api_key:
        logger.debug("Centrifugo API URL or API key not configured; skipping call.")
        return None

    url = f"{api_url.rstrip('/')}/{endpoint_path.lstrip('/')}"
    try:
        resp = _session.post(
            url,
            json=payload,
            headers={
                "Content-Type": "application/json",
                "X-API-Key": api_key,
            },
            timeout=_HTTP_TIMEOUT_SECONDS,
        )
        if resp.status_code >= 400:
            logger.warning(
                "Centrifugo API %s returned HTTP %s: %s",
                endpoint_path,
                resp.status_code,
                resp.text[:200],
            )
            return None
        return resp.json()
    except Exception as exc:  # noqa: BLE001
        logger.warning("Centrifugo API %s failed: %s", endpoint_path, exc)
        return None


def publish(channel: str, data: dict[str, Any]) -> bool:
    """Publish a single JSON message to a Centrifugo channel."""
    if not channel or not isinstance(data, dict):
        return False
    result = _api_call("publish", {"channel": channel, "data": data})
    return result is not None and "error" not in result


def broadcast(channels: Iterable[str], data: dict[str, Any]) -> bool:
    """Publish the same JSON payload to multiple Centrifugo channels in one call."""
    channel_list = [ch for ch in channels if ch]
    if not channel_list or not isinstance(data, dict):
        return False
    result = _api_call("broadcast", {"channels": channel_list, "data": data})
    return result is not None and "error" not in result


def publish_to_room(
    room_id: int | str, event_type: str, payload: dict[str, Any]
) -> bool:
    """Publish a room-scoped event onto ``chat:room_<room_id>``."""
    return publish(
        room_channel(room_id),
        {"type": event_type, "room_id": int(room_id), **payload},
    )


def publish_to_user(
    user_id: int | str, event_type: str, payload: dict[str, Any]
) -> bool:
    """Publish a user-scoped event onto ``personal:user#<user_id>``."""
    return publish(
        user_channel(user_id),
        {"type": event_type, **payload},
    )


def get_presence_user_ids(channel: str) -> set[int]:
    """Return the set of currently subscribed user IDs for a Centrifugo channel."""
    result = _api_call("presence", {"channel": channel})
    if not result or "result" not in result:
        return set()
    presence_map = result["result"].get("presence") or {}
    user_ids: set[int] = set()
    for client_info in presence_map.values():
        raw_uid = client_info.get("user")
        if raw_uid is not None:
            try:
                user_ids.add(int(raw_uid))
            except (TypeError, ValueError):
                continue
    return user_ids


def is_user_in_room(room_id: int | str, user_id: int) -> bool:
    """Check whether ``user_id`` currently has an active subscription in ``chat:room_<room_id>``."""
    return int(user_id) in get_presence_user_ids(room_channel(room_id))
