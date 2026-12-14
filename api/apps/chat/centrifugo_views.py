"""
Centrifugo v6 token minting and HTTP proxy endpoints (subscribe + RPC).

- GET  /api/chat/realtime-token/        Mints short-lived HS256 Centrifugo JWT
                                        (supports both JWT Bearer and Django Session auth).
- POST /api/chat/centrifugo/subscribe/  Authorizes room subscriptions & returns initial state.
- POST /api/chat/centrifugo/rpc/        Handles bidirectional chat, collab, and huddle/SFU RPCs.
"""

from __future__ import annotations

import json
import logging
import time
from typing import Any

import jwt
from django.conf import settings
from django.contrib.auth import get_user_model
from django.utils import timezone
from django_redis import get_redis_connection
from rest_framework import status
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from .models import ChatRoom, Message, Notification
from .realtime import (
    GLOBAL_PRESENCE_CHANNEL,
    get_presence_user_ids,
    is_user_in_room,
    publish_to_room,
    publish_to_user,
    user_channel,
)
from .serializers import MessageSerializer
from .sfu import sfu_service

logger = logging.getLogger(__name__)
User = get_user_model()

# Redis TTLs for ephemeral room state
TYPING_TTL = 5  # 5 seconds
NOTE_TTL = 60 * 60 * 2  # 2 hours
CURSOR_TTL = 10  # 10 seconds
HUDDLE_TTL = 300  # 5 minutes

# Upgrade P2P mesh huddle to Cloudflare SFU when participant count reaches threshold
SFU_PARTICIPANT_THRESHOLD = 3


def serialize_user(user) -> dict[str, Any]:
    avatar = getattr(user, "avatar", None)
    return {
        "id": user.id,
        "name": user.name,
        "avatar": avatar.url if avatar else None,
    }


def _get_redis():
    try:
        return get_redis_connection("default")
    except Exception:  # noqa: BLE001
        return None


def _get_note_state(room_id: int) -> str | None:
    conn = _get_redis()
    if conn is None:
        return None
    value = conn.get(f"chat:note:{room_id}")
    return value.decode() if isinstance(value, bytes) else value


def _set_note_state(room_id: int, content: str) -> None:
    conn = _get_redis()
    if conn is not None:
        conn.set(f"chat:note:{room_id}", content, ex=NOTE_TTL)


def _get_cursor_state(room_id: int) -> dict[int, dict[str, Any]]:
    conn = _get_redis()
    if conn is None:
        return {}
    values = conn.hgetall(f"chat:cursors:{room_id}")
    if not values:
        return {}
    result: dict[int, dict[str, Any]] = {}
    for uid, val in values.items():
        uid_str = uid.decode() if isinstance(uid, bytes) else str(uid)
        val_str = val.decode() if isinstance(val, bytes) else val
        try:
            result[int(uid_str)] = json.loads(val_str)
        except (ValueError, TypeError):
            continue
    return result


def _set_cursor_state(room_id: int, user_id: int, cursor: dict[str, Any]) -> None:
    conn = _get_redis()
    if conn is None:
        return
    key = f"chat:cursors:{room_id}"
    pipe = conn.pipeline(True)
    pipe.hset(key, user_id, json.dumps(cursor))
    pipe.expire(key, CURSOR_TTL)
    pipe.execute()


def _set_typing_state(room_id: int, user_id: int, is_typing: bool) -> None:
    conn = _get_redis()
    if conn is None:
        return
    key = f"chat:typing:{room_id}"
    if is_typing:
        pipe = conn.pipeline(True)
        pipe.hset(key, user_id, int(time.time()))
        pipe.expire(key, TYPING_TTL)
        pipe.execute()
    else:
        conn.hdel(key, user_id)


def _get_huddle_participants(room_id: int) -> list[dict[str, Any]]:
    conn = _get_redis()
    if conn is None:
        return []
    key = f"chat:huddle:{room_id}"
    values = conn.hgetall(key)
    if not values:
        return []

    # Prune ghost huddle participants who are no longer connected to Centrifugo
    active_ids = get_presence_user_ids(GLOBAL_PRESENCE_CHANNEL)
    participants: list[dict[str, Any]] = []
    stale_ids: list[int] = []
    for raw_uid, raw_payload in values.items():
        uid_int = int(raw_uid.decode() if isinstance(raw_uid, bytes) else raw_uid)
        payload_str = (
            raw_payload.decode() if isinstance(raw_payload, bytes) else raw_payload
        )
        if active_ids and uid_int not in active_ids:
            stale_ids.append(uid_int)
            continue
        participants.append(json.loads(payload_str))

    if stale_ids:
        conn.hdel(key, *stale_ids)
        for uid_int in stale_ids:
            sfu_service.remove_user_session(room_id, uid_int)
        if not participants:
            sfu_service.cleanup_room(room_id)

    return participants


def _add_huddle_participant(room_id: int, user) -> list[dict[str, Any]]:
    conn = _get_redis()
    user_payload = serialize_user(user)
    if conn is None:
        return [user_payload]
    key = f"chat:huddle:{room_id}"
    pipe = conn.pipeline(True)
    pipe.hset(key, user.id, json.dumps(user_payload))
    pipe.expire(key, HUDDLE_TTL)
    pipe.execute()
    return _get_huddle_participants(room_id)


def _remove_huddle_participant(room_id: int, user_id: int) -> list[dict[str, Any]]:
    conn = _get_redis()
    if conn is None:
        sfu_service.remove_user_session(room_id, user_id)
        return []
    key = f"chat:huddle:{room_id}"
    if conn.hexists(key, user_id):
        pipe = conn.pipeline(True)
        pipe.hdel(key, user_id)
        pipe.expire(key, HUDDLE_TTL)
        pipe.execute()
    sfu_service.remove_user_session(room_id, user_id)
    participants = _get_huddle_participants(room_id)
    if not participants:
        sfu_service.cleanup_room(room_id)
    return participants


def notify_room_participants(
    chat_room: ChatRoom, sender, message_data: dict[str, Any]
) -> None:
    """Create persistent notifications & push realtime alerts to out-of-room participants."""
    participant_ids = list(
        chat_room.participants.exclude(id=sender.id).values_list("id", flat=True)
    )
    msg_content = message_data.get("content", "")
    msg_attachment = message_data.get("attachment")

    for participant_id in participant_ids:
        if is_user_in_room(chat_room.id, participant_id):
            continue

        Notification.objects.update_or_create(
            user_id=participant_id,
            chat_room_id=chat_room.id,
            is_read=False,
            defaults={
                "content": f"New message from {sender.name}",
                "created_at": timezone.now(),
            },
        )

        publish_to_user(
            participant_id,
            "global.new_message_notification",
            {
                "chat_room_id": chat_room.id,
                "sender_id": sender.id,
                "sender_name": sender.name,
                "message_content": msg_content[:100] if msg_content else None,
                "has_attachment": bool(msg_attachment),
            },
        )


def _parse_room_id(channel: str) -> int | None:
    if not channel or not channel.startswith("chat:room_"):
        return None
    raw_id = channel[len("chat:room_") :]
    try:
        return int(raw_id)
    except ValueError:
        return None


def _get_proxy_user(request) -> Any | None:
    raw_user = request.data.get("user")
    if not raw_user:
        return None
    try:
        return User.objects.get(id=int(raw_user))
    except (ValueError, TypeError, User.DoesNotExist):
        return None


def _centrifugo_error(code: int, message: str) -> Response:
    return Response(
        {"error": {"code": code, "message": message}}, status=status.HTTP_200_OK
    )


class RealtimeTokenView(APIView):
    """Mint a short-lived Centrifugo HS256 connection JWT for the authenticated user."""

    permission_classes = (IsAuthenticated,)

    def get(self, request):
        enabled = bool(getattr(settings, "CENTRIFUGO_ENABLED", True))
        secret = getattr(settings, "CENTRIFUGO_TOKEN_HMAC_SECRET_KEY", "")
        ws_url = getattr(settings, "CENTRIFUGO_WS_URL", "/connection/websocket")
        ttl = int(getattr(settings, "CENTRIFUGO_TOKEN_TTL_SECONDS", 900))
        u_info = serialize_user(request.user)
        u_channel = user_channel(request.user.id)

        if not enabled or not secret:
            return Response(
                {
                    "enabled": False,
                    "token": None,
                    "ws_url": ws_url,
                    "user_channel": u_channel,
                    "global_channel": GLOBAL_PRESENCE_CHANNEL,
                    "user": u_info,
                },
                status=status.HTTP_200_OK,
            )

        now = int(time.time())
        token = jwt.encode(
            {
                "sub": str(request.user.id),
                "info": u_info,
                "iat": now,
                "exp": now + ttl,
            },
            secret,
            algorithm="HS256",
        )
        if isinstance(token, bytes):
            token = token.decode("utf-8")

        return Response(
            {
                "enabled": True,
                "token": token,
                "ws_url": ws_url,
                "user_channel": u_channel,
                "global_channel": GLOBAL_PRESENCE_CHANNEL,
                "user": u_info,
            },
            status=status.HTTP_200_OK,
        )


class CentrifugoSubscribeProxyView(APIView):
    """
    Centrifugo subscribe proxy for ``chat:room_<id>``.

    Verifies room membership and returns initial collaborative note, cursor state,
    and active huddle participants directly in the subscription response ``data``.
    """

    authentication_classes = ()
    permission_classes = (AllowAny,)
    throttle_classes = ()

    def post(self, request):
        user = _get_proxy_user(request)
        if not user:
            return _centrifugo_error(103, "Authentication required")

        channel = request.data.get("channel", "")
        room_id = _parse_room_id(channel)
        if room_id is None:
            return _centrifugo_error(102, "Invalid room channel")

        is_participant = ChatRoom.objects.filter(
            id=room_id, participants__id=user.id
        ).exists()
        if not is_participant:
            return _centrifugo_error(103, "Not a participant of this room")

        return Response(
            {
                "result": {
                    "info": serialize_user(user),
                    "data": {
                        "room_id": room_id,
                        "collab_state": _get_note_state(room_id),
                        "cursor_state": _get_cursor_state(room_id),
                        "huddle_participants": _get_huddle_participants(room_id),
                    },
                }
            },
            status=status.HTTP_200_OK,
        )


class CentrifugoRpcProxyView(APIView):
    """
    Centrifugo RPC proxy handling client-initiated actions over the WebSocket.

    Supported methods:
    - chat.send_message, chat.edit_message, chat.delete_message
    - chat.typing, chat.collab_update, chat.cursor_update
    - huddle.join, huddle.leave, huddle.signal
    - huddle.sfu_publish, huddle.sfu_subscribe, huddle.sfu_renegotiate
    - global.refresh
    """

    authentication_classes = ()
    permission_classes = (AllowAny,)
    throttle_classes = ()

    def post(self, request):
        user = _get_proxy_user(request)
        if not user:
            return _centrifugo_error(103, "Authentication required")

        method = request.data.get("method", "")
        data = request.data.get("data") or {}
        if not isinstance(data, dict):
            return _centrifugo_error(102, "Invalid RPC payload")

        handlers = {
            "chat.send_message": self._chat_send_message,
            "chat.edit_message": self._chat_edit_message,
            "chat.delete_message": self._chat_delete_message,
            "chat.typing": self._chat_typing,
            "chat.collab_update": self._chat_collab_update,
            "chat.cursor_update": self._chat_cursor_update,
            "huddle.join": self._huddle_join,
            "huddle.leave": self._huddle_leave,
            "huddle.signal": self._huddle_signal,
            "huddle.sfu_publish": self._huddle_sfu_publish,
            "huddle.sfu_subscribe": self._huddle_sfu_subscribe,
            "huddle.sfu_renegotiate": self._huddle_sfu_renegotiate,
            "global.refresh": self._global_refresh,
        }

        handler = handlers.get(method)
        if not handler:
            return _centrifugo_error(104, f"Unknown RPC method: {method}")

        return handler(user, data)

    def _require_room_participant(self, user, room_id: Any) -> ChatRoom | None:
        if not room_id:
            return None
        try:
            room_id_int = int(room_id)
        except (TypeError, ValueError):
            return None
        return ChatRoom.objects.filter(id=room_id_int, participants__id=user.id).first()

    # -------------------- Chat RPCs --------------------

    def _chat_send_message(self, user, data: dict[str, Any]) -> Response:
        room = self._require_room_participant(user, data.get("room_id"))
        if not room:
            return _centrifugo_error(103, "Not a participant of this room")

        content = (data.get("content") or "").strip()
        if not content:
            return _centrifugo_error(102, "Message content required")

        message = Message.objects.create(chat_room=room, sender=user, content=content)
        message_data = MessageSerializer(message).data

        publish_to_room(room.id, "chat.message", {"message": message_data})
        notify_room_participants(room, user, message_data)

        return Response({"result": {"data": {"message": message_data}}})

    def _chat_edit_message(self, user, data: dict[str, Any]) -> Response:
        room = self._require_room_participant(user, data.get("room_id"))
        if not room:
            return _centrifugo_error(103, "Not a participant of this room")

        message_id = data.get("message_id")
        content = (data.get("content") or "").strip()
        if not isinstance(message_id, int) or not content:
            return _centrifugo_error(102, "Valid message_id and content required")

        try:
            message = Message.objects.get(
                id=message_id, chat_room_id=room.id, sender_id=user.id
            )
        except Message.DoesNotExist:
            return _centrifugo_error(104, "Message not found")

        message.content = content
        message.save(update_fields=["content", "updated_at"])
        message_data = MessageSerializer(message).data

        publish_to_room(room.id, "chat.message_updated", {"message": message_data})
        return Response({"result": {"data": {"message": message_data}}})

    def _chat_delete_message(self, user, data: dict[str, Any]) -> Response:
        room = self._require_room_participant(user, data.get("room_id"))
        if not room:
            return _centrifugo_error(103, "Not a participant of this room")

        message_id = data.get("message_id")
        if not isinstance(message_id, int):
            return _centrifugo_error(102, "Valid message_id required")

        deleted_count, _ = Message.objects.filter(
            id=message_id, chat_room_id=room.id, sender_id=user.id
        ).delete()
        if not deleted_count:
            return _centrifugo_error(104, "Message not found")

        publish_to_room(room.id, "chat.message_deleted", {"message_id": message_id})
        return Response({"result": {"data": {"message_id": message_id}}})

    def _chat_typing(self, user, data: dict[str, Any]) -> Response:
        room = self._require_room_participant(user, data.get("room_id"))
        if not room:
            return _centrifugo_error(103, "Not a participant of this room")

        is_typing = bool(data.get("is_typing"))
        _set_typing_state(room.id, user.id, is_typing)
        publish_to_room(
            room.id,
            "chat.typing_status",
            {"user_id": user.id, "is_typing": is_typing},
        )
        return Response({"result": {"data": {"ok": True}}})

    def _chat_collab_update(self, user, data: dict[str, Any]) -> Response:
        room = self._require_room_participant(user, data.get("room_id"))
        if not room:
            return _centrifugo_error(103, "Not a participant of this room")

        content = data.get("content")
        if content is None:
            return Response({"result": {"data": {"ok": True}}})

        if _get_note_state(room.id) != content:
            _set_note_state(room.id, content)
            publish_to_room(
                room.id,
                "chat.collab_update",
                {"content": content, "user": serialize_user(user)},
            )
        return Response({"result": {"data": {"ok": True}}})

    def _chat_cursor_update(self, user, data: dict[str, Any]) -> Response:
        room = self._require_room_participant(user, data.get("room_id"))
        if not room:
            return _centrifugo_error(103, "Not a participant of this room")

        cursor = data.get("cursor")
        if cursor is None:
            return Response({"result": {"data": {"ok": True}}})

        _set_cursor_state(room.id, user.id, cursor)
        publish_to_room(
            room.id,
            "chat.cursor_update",
            {"cursor": cursor, "user": serialize_user(user)},
        )
        return Response({"result": {"data": {"ok": True}}})

    # -------------------- Huddle & SFU RPCs --------------------

    def _huddle_join(self, user, data: dict[str, Any]) -> Response:
        room = self._require_room_participant(user, data.get("room_id"))
        if not room:
            return _centrifugo_error(103, "Not a participant of this room")

        participants = _add_huddle_participant(room.id, user)
        sfu_active = sfu_service.is_sfu_active(room.id)

        publish_to_room(
            room.id,
            "chat.huddle_participants",
            {"participants": participants},
        )

        sfu_upgrade = False
        if sfu_active:
            sfu_upgrade = True
        elif (
            len(participants) >= SFU_PARTICIPANT_THRESHOLD and sfu_service.is_configured
        ):
            sfu_service.set_sfu_active(room.id)
            publish_to_room(room.id, "huddle.sfu_upgrade", {})
            sfu_upgrade = True

        return Response(
            {
                "result": {
                    "data": {
                        "room_id": room.id,
                        "participants": participants,
                        "sfu_upgrade": sfu_upgrade,
                    }
                }
            }
        )

    def _huddle_leave(self, user, data: dict[str, Any]) -> Response:
        room = self._require_room_participant(user, data.get("room_id"))
        if not room:
            return Response({"result": {"data": {"ok": True}}})

        participants = _remove_huddle_participant(room.id, user.id)
        publish_to_room(
            room.id,
            "chat.huddle_participants",
            {"participants": participants},
        )
        return Response(
            {"result": {"data": {"room_id": room.id, "participants": participants}}}
        )

    def _huddle_signal(self, user, data: dict[str, Any]) -> Response:
        room = self._require_room_participant(user, data.get("room_id"))
        if not room:
            return _centrifugo_error(103, "Not a participant of this room")

        target_id = data.get("target_id")
        payload = data.get("payload")
        if not isinstance(target_id, int) or payload is None:
            return _centrifugo_error(102, "Valid target_id and payload required")

        publish_to_user(
            target_id,
            "huddle.signal",
            {
                "room_id": room.id,
                "from": serialize_user(user),
                "payload": payload,
            },
        )
        return Response({"result": {"data": {"ok": True}}})

    def _huddle_sfu_publish(self, user, data: dict[str, Any]) -> Response:
        room = self._require_room_participant(user, data.get("room_id"))
        if not room:
            return _centrifugo_error(103, "Not a participant of this room")

        track_name = data.get("track_name")
        sdp_offer = data.get("sdp_offer")
        if not track_name or not sdp_offer:
            return _centrifugo_error(102, "Missing track_name or sdp_offer")

        session_id = sfu_service.get_user_session(room.id, user.id)
        if not session_id:
            session_result = sfu_service.create_session_for_user(room.id, user.id)
            if not session_result:
                return _centrifugo_error(500, "Failed to create SFU session")
            session_id = session_result["session_id"]

        result = sfu_service.add_track(
            room_id=room.id,
            session_id=session_id,
            track_name=track_name,
            user_id=user.id,
            sdp_offer=sdp_offer,
        )
        if not result:
            return _centrifugo_error(500, "Failed to publish track to SFU")

        publish_to_room(
            room.id,
            "huddle.sfu_track_added",
            {
                "user_id": user.id,
                "user_name": user.name,
                "track_name": track_name,
            },
        )

        return Response(
            {
                "result": {
                    "data": {
                        "type": "huddle.sfu_publish_answer",
                        "room_id": room.id,
                        "session_id": session_id,
                        "track_name": track_name,
                        "sdp_answer": result.get("sessionDescription", {}),
                        "tracks": result.get("tracks", []),
                    }
                }
            }
        )

    def _huddle_sfu_subscribe(self, user, data: dict[str, Any]) -> Response:
        room = self._require_room_participant(user, data.get("room_id"))
        if not room:
            return _centrifugo_error(103, "Not a participant of this room")

        session_id = sfu_service.get_user_session(room.id, user.id)
        if not session_id:
            session_result = sfu_service.create_session_for_user(room.id, user.id)
            if not session_result:
                return _centrifugo_error(500, "Failed to create SFU session")
            session_id = session_result["session_id"]

        result = sfu_service.subscribe_to_tracks(
            subscriber_session_id=session_id,
            room_id=room.id,
            user_id=user.id,
        )
        if not result:
            return _centrifugo_error(
                500, "Failed to subscribe to SFU tracks (or no remote tracks available)"
            )

        return Response(
            {
                "result": {
                    "data": {
                        "type": "huddle.sfu_subscribe_offer",
                        "room_id": room.id,
                        "session_id": session_id,
                        "sdp_offer": result.get("sessionDescription", {}),
                        "tracks": result.get("tracks", []),
                        "requires_renegotiation": result.get(
                            "requiresImmediateRenegotiation", True
                        ),
                    }
                }
            }
        )

    def _huddle_sfu_renegotiate(self, user, data: dict[str, Any]) -> Response:
        room = self._require_room_participant(user, data.get("room_id"))
        if not room:
            return _centrifugo_error(103, "Not a participant of this room")

        sdp_answer = data.get("sdp_answer")
        if not sdp_answer:
            return _centrifugo_error(102, "Missing sdp_answer")

        session_id = sfu_service.get_user_session(room.id, user.id)
        if not session_id:
            return _centrifugo_error(104, "No SFU session found for renegotiation")

        result = sfu_service.renegotiate_session(
            session_id=session_id,
            sdp_answer=sdp_answer,
        )
        if not result:
            return _centrifugo_error(500, "Failed to complete SFU renegotiation")

        return Response(
            {
                "result": {
                    "data": {
                        "type": "huddle.sfu_renegotiate_complete",
                        "room_id": room.id,
                        "success": True,
                    }
                }
            }
        )

    # -------------------- Global RPCs --------------------

    def _global_refresh(self, user, data: dict[str, Any]) -> Response:
        online_users = sorted(get_presence_user_ids(GLOBAL_PRESENCE_CHANNEL))
        return Response(
            {
                "result": {
                    "data": {
                        "type": "global.online_users",
                        "online_users": online_users,
                    }
                }
            }
        )
