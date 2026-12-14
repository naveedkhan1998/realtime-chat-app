from unittest.mock import patch

import jwt
import pytest
from django.conf import settings
from django.contrib.auth import get_user_model
from django.test import override_settings
from rest_framework.test import APIClient

from apps.chat.models import ChatRoom, ChatRoomParticipant, Message

User = get_user_model()

LOCAL_STORAGES = {
    "default": {"BACKEND": "django.core.files.storage.FileSystemStorage"},
    "staticfiles": {"BACKEND": "django.contrib.staticfiles.storage.StaticFilesStorage"},
}


@pytest.mark.django_db
def test_create_chat_room_and_participants():
    user1 = User.objects.create_user(email="user1@example.com", name="User One")
    user2 = User.objects.create_user(email="user2@example.com", name="User Two")

    room = ChatRoom.objects.create(is_group_chat=False)
    p1 = ChatRoomParticipant.objects.create(chat_room=room, user=user1, role="admin")
    p2 = ChatRoomParticipant.objects.create(chat_room=room, user=user2, role="member")

    assert room.participants.count() == 2
    assert p1.role == "admin"
    assert p2.role == "member"
    assert "User One" in str(room) or "User Two" in str(room)


@pytest.mark.django_db
def test_create_group_chat_and_messages():
    admin = User.objects.create_user(email="lead@example.com", name="Team Lead")
    member = User.objects.create_user(email="dev@example.com", name="Dev")

    group = ChatRoom.objects.create(name="Project Huddle", is_group_chat=True)
    ChatRoomParticipant.objects.create(chat_room=group, user=admin, role="admin")
    ChatRoomParticipant.objects.create(chat_room=group, user=member, role="member")

    assert str(group) == "Project Huddle"

    msg = Message.objects.create(
        chat_room=group,
        sender=admin,
        content="Starting an audio huddle now!",
    )
    assert msg.content == "Starting an audio huddle now!"
    assert msg.chat_room == group
    assert msg.sender == admin


@pytest.mark.django_db
@override_settings(STORAGES=LOCAL_STORAGES)
def test_realtime_token_endpoint_mints_centrifugo_jwt():
    user = User.objects.create_user(email="tok@example.com", name="Token User")
    client = APIClient()

    # Unauthenticated should be rejected
    unauth = client.get("/api/chat/realtime-token/")
    assert unauth.status_code in (401, 403)

    # Authenticated user receives valid HS256 Centrifugo token
    client.force_authenticate(user=user)
    resp = client.get("/api/chat/realtime-token/")
    assert resp.status_code == 200
    data = resp.json()
    assert data["enabled"] is True
    assert data["user_channel"] == f"personal:user#{user.id}"
    assert data["global_channel"] == "global:presence"
    assert data["user"]["id"] == user.id

    decoded = jwt.decode(
        data["token"],
        settings.CENTRIFUGO_TOKEN_HMAC_SECRET_KEY,
        algorithms=["HS256"],
    )
    assert decoded["sub"] == str(user.id)
    assert decoded["info"]["name"] == "Token User"


@pytest.mark.django_db
@override_settings(STORAGES=LOCAL_STORAGES)
def test_centrifugo_subscribe_proxy_enforces_membership():
    member = User.objects.create_user(email="m@example.com", name="Member")
    outsider = User.objects.create_user(email="o@example.com", name="Outsider")
    room = ChatRoom.objects.create(name="Private Room", is_group_chat=True)
    ChatRoomParticipant.objects.create(chat_room=room, user=member, role="admin")

    client = APIClient()

    # Outsider denied
    denied = client.post(
        "/api/chat/centrifugo/subscribe/",
        {"user": str(outsider.id), "channel": f"chat:room_{room.id}"},
        format="json",
    )
    assert denied.status_code == 200
    assert denied.json()["error"]["code"] == 103

    # Member allowed and receives initial state payload
    allowed = client.post(
        "/api/chat/centrifugo/subscribe/",
        {"user": str(member.id), "channel": f"chat:room_{room.id}"},
        format="json",
    )
    assert allowed.status_code == 200
    body = allowed.json()
    assert "result" in body
    assert body["result"]["info"]["id"] == member.id
    assert body["result"]["data"]["room_id"] == room.id


@pytest.mark.django_db
@override_settings(STORAGES=LOCAL_STORAGES)
@patch("apps.chat.centrifugo_views.publish_to_room")
@patch("apps.chat.centrifugo_views.notify_room_participants")
def test_centrifugo_rpc_send_edit_delete_message(mock_notify, mock_publish):
    user = User.objects.create_user(email="sender@example.com", name="Sender")
    room = ChatRoom.objects.create(name="RPC Room", is_group_chat=True)
    ChatRoomParticipant.objects.create(chat_room=room, user=user, role="admin")

    client = APIClient()

    # Send message
    send_resp = client.post(
        "/api/chat/centrifugo/rpc/",
        {
            "user": str(user.id),
            "method": "chat.send_message",
            "data": {"room_id": room.id, "content": "Hello Centrifugo!"},
        },
        format="json",
    )
    assert send_resp.status_code == 200
    msg_id = send_resp.json()["result"]["data"]["message"]["id"]
    assert Message.objects.filter(id=msg_id, content="Hello Centrifugo!").exists()
    mock_publish.assert_called_with(
        room.id,
        "chat.message",
        {"message": send_resp.json()["result"]["data"]["message"]},
    )
    assert mock_notify.called

    # Edit message
    edit_resp = client.post(
        "/api/chat/centrifugo/rpc/",
        {
            "user": str(user.id),
            "method": "chat.edit_message",
            "data": {"room_id": room.id, "message_id": msg_id, "content": "Edited!"},
        },
        format="json",
    )
    assert edit_resp.status_code == 200
    assert Message.objects.get(id=msg_id).content == "Edited!"

    # Delete message
    del_resp = client.post(
        "/api/chat/centrifugo/rpc/",
        {
            "user": str(user.id),
            "method": "chat.delete_message",
            "data": {"room_id": room.id, "message_id": msg_id},
        },
        format="json",
    )
    assert del_resp.status_code == 200
    assert not Message.objects.filter(id=msg_id).exists()
