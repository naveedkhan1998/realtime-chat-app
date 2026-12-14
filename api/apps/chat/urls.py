from django.urls import path, include
from rest_framework.routers import DefaultRouter
from .centrifugo_views import (
    CentrifugoRpcProxyView,
    CentrifugoSubscribeProxyView,
    RealtimeTokenView,
)
from .views import (
    FriendRequestViewSet,
    FriendshipViewSet,
    ChatRoomViewSet,
    MessageViewSet,
    MessageReadReceiptViewSet,
    TypingStatusViewSet,
    NotificationViewSet,
    get_ice_servers,
    get_upload_url,
)

router = DefaultRouter()
router.register(r"friend-requests", FriendRequestViewSet, basename="friendrequest")
router.register(r"friendships", FriendshipViewSet, basename="friendship")
router.register(r"chat-rooms", ChatRoomViewSet, basename="chatroom")
router.register(r"messages", MessageViewSet, basename="message")
router.register(
    r"message-read-receipts", MessageReadReceiptViewSet, basename="messagereadreceipt"
)
router.register(r"typing-status", TypingStatusViewSet, basename="typingstatus")
router.register(r"notifications", NotificationViewSet, basename="notification")

urlpatterns = [
    path("", include(router.urls)),
    path("ice-servers/", get_ice_servers, name="ice-servers"),
    path("upload-url/", get_upload_url, name="upload-url"),
    path("realtime-token/", RealtimeTokenView.as_view(), name="realtime-token"),
    path(
        "centrifugo/subscribe/",
        CentrifugoSubscribeProxyView.as_view(),
        name="centrifugo-subscribe-proxy",
    ),
    path(
        "centrifugo/rpc/",
        CentrifugoRpcProxyView.as_view(),
        name="centrifugo-rpc-proxy",
    ),
]
