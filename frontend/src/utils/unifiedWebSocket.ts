/**
 * Unified WebSocket Service (Centrifugo v6) - Single multiplexed connection for all real-time features.
 *
 * Uses `centrifuge-js` over Centrifugo v6 with:
 * - Short-lived HS256 connection JWTs minted by `/api/chat/realtime-token/`
 * - Native Centrifugo heartbeats, automatic reconnect backoff, and missed-message recovery
 * - Native presence + join/leave on `global:presence` and `chat:room_<id>`
 * - User-scoped notifications & WebRTC signaling on `personal:user#<id>`
 * - Bidirectional chat, collaboration, and huddle/SFU actions via `client.rpc(...)`
 */

import {
  Centrifuge,
  type JoinContext,
  type LeaveContext,
  type PublicationContext,
  type SubscribedContext,
  type Subscription,
} from 'centrifuge';
import { Message, ChatRoom } from '@/services/chatApi';
import { getCookie, setCookie } from '@/utils/cookie';

// ==================== Event Types ====================

export interface AuthRequiredEvent {
  type: 'auth.required';
  message: string;
}

export interface AuthSuccessEvent {
  type: 'auth.success';
  user: UserData;
  online_users: number[];
}

export interface AuthErrorEvent {
  type: 'auth.error';
  message: string;
}

export interface GlobalOnlineUsersEvent {
  type: 'global.online_users';
  online_users: number[];
}

export interface GlobalUserOnlineEvent {
  type: 'global.user_online';
  user_id: number;
}

export interface GlobalUserOfflineEvent {
  type: 'global.user_offline';
  user_id: number;
}

export interface GlobalChatRoomCreatedEvent {
  type: 'global.chat_room_created';
  room: ChatRoom;
}

export interface GlobalNewMessageNotificationEvent {
  type: 'global.new_message_notification';
  chat_room_id: number;
  sender_id: number;
  sender_name?: string;
  message_content?: string;
  has_attachment?: boolean;
}

export interface GlobalRemovedFromRoomEvent {
  type: 'global.removed_from_room';
  room_id: number;
}

export interface GlobalPromotedToAdminEvent {
  type: 'global.promoted_to_admin';
  room_id: number;
  room_name?: string;
}

export interface ChatSubscribedEvent {
  type: 'chat.subscribed';
  room_id: number;
  presence: PresenceState;
}

export interface ChatUnsubscribedEvent {
  type: 'chat.unsubscribed';
  room_id: number;
}

export interface ChatRoomUpdatedEvent {
  type: 'chat.room_updated';
  room: ChatRoom;
}

export interface ChatMessageEvent {
  type: 'chat.message';
  room_id: number;
  message: Message;
}

export interface ChatMessageUpdatedEvent {
  type: 'chat.message_updated';
  room_id: number;
  message: Message;
}

export interface ChatMessageDeletedEvent {
  type: 'chat.message_deleted';
  room_id: number;
  message_id: number;
}

export interface ChatTypingStatusEvent {
  type: 'chat.typing_status';
  room_id: number;
  user_id: number;
  is_typing: boolean;
}

export interface ChatPresenceUpdateEvent {
  type: 'chat.presence_update';
  room_id: number;
  action: 'join' | 'leave';
  user: UserData;
}

export interface ChatCollabStateEvent {
  type: 'chat.collab_state';
  room_id: number;
  content: string;
}

export interface ChatCollabUpdateEvent {
  type: 'chat.collab_update';
  room_id: number;
  content: string;
  user: UserData;
}

export interface ChatCursorStateEvent {
  type: 'chat.cursor_state';
  room_id: number;
  cursors: Record<number, CursorPosition>;
}

export interface ChatCursorUpdateEvent {
  type: 'chat.cursor_update';
  room_id: number;
  cursor: CursorPosition;
  user: UserData;
}

export interface ChatHuddleParticipantsEvent {
  type: 'chat.huddle_participants';
  room_id: number;
  participants: HuddleParticipant[];
}

export interface HuddleSignalEvent {
  type: 'huddle.signal';
  room_id: number;
  from: UserData;
  payload: HuddleSignalPayload;
}

export interface HuddleSfuUpgradeEvent {
  type: 'huddle.sfu_upgrade';
  room_id: number;
}

export interface HuddleSfuSessionEvent {
  type: 'huddle.sfu_session';
  room_id: number;
  use_sfu: boolean;
}

export interface HuddleSfuPublishAnswerEvent {
  type: 'huddle.sfu_publish_answer';
  room_id: number;
  session_id?: string;
  track_name: string;
  sdp_answer: RTCSessionDescriptionInit;
  tracks: Array<{ mid: string; trackName: string }>;
}

export interface HuddleSfuSubscribeAnswerEvent {
  type: 'huddle.sfu_subscribe_answer';
  room_id: number;
  sdp_answer: RTCSessionDescriptionInit;
  tracks: Array<{ mid: string; trackName: string }>;
}

export interface HuddleSfuSubscribeOfferEvent {
  type: 'huddle.sfu_subscribe_offer';
  room_id: number;
  session_id: string;
  sdp_offer: RTCSessionDescriptionInit;
  tracks: Array<{
    mid: string;
    trackName: string;
    sessionId: string;
    userId?: number;
  }>;
  requires_renegotiation: boolean;
}

export interface HuddleSfuTrackAddedEvent {
  type: 'huddle.sfu_track_added';
  room_id: number;
  user_id: number;
  user_name: string;
  track_name: string;
}

export interface HuddleSfuRenegotiateCompleteEvent {
  type: 'huddle.sfu_renegotiate_complete';
  room_id: number;
  success: boolean;
}

export interface PresenceAckEvent {
  type: 'presence.ack';
}

export interface SystemPongEvent {
  type: 'pong';
  timestamp: number;
}

export interface ErrorEvent {
  type: 'error';
  code?: string;
  message: string;
}

// Union of all events
export type UnifiedWebSocketEvent =
  | AuthRequiredEvent
  | AuthSuccessEvent
  | AuthErrorEvent
  | GlobalOnlineUsersEvent
  | GlobalUserOnlineEvent
  | GlobalUserOfflineEvent
  | GlobalChatRoomCreatedEvent
  | GlobalNewMessageNotificationEvent
  | GlobalRemovedFromRoomEvent
  | GlobalPromotedToAdminEvent
  | ChatSubscribedEvent
  | ChatUnsubscribedEvent
  | ChatRoomUpdatedEvent
  | ChatMessageEvent
  | ChatMessageUpdatedEvent
  | ChatMessageDeletedEvent
  | ChatTypingStatusEvent
  | ChatPresenceUpdateEvent
  | ChatCollabStateEvent
  | ChatCollabUpdateEvent
  | ChatCursorStateEvent
  | ChatCursorUpdateEvent
  | ChatHuddleParticipantsEvent
  | HuddleSignalEvent
  | HuddleSfuUpgradeEvent
  | HuddleSfuSessionEvent
  | HuddleSfuPublishAnswerEvent
  | HuddleSfuSubscribeAnswerEvent
  | HuddleSfuSubscribeOfferEvent
  | HuddleSfuTrackAddedEvent
  | HuddleSfuRenegotiateCompleteEvent
  | PresenceAckEvent
  | SystemPongEvent
  | ErrorEvent;

// ==================== Helper Types ====================

export interface UserData {
  id: number;
  name: string;
  avatar?: string | null;
}

export interface PresenceState {
  count: number;
  users: Array<UserData & { last_seen?: string }>;
  truncated: boolean;
}

export interface CursorPosition {
  start: number;
  end: number;
}

export interface HuddleParticipant {
  id: number;
  name: string;
  avatar?: string | null;
}

export interface HuddleSignalPayload {
  type: 'offer' | 'answer' | 'candidate';
  sdp?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
}

interface RealtimeTokenPayload {
  enabled: boolean;
  token: string | null;
  ws_url: string;
  user_channel: string;
  global_channel: string;
  user: UserData;
}

interface QueuedRpc {
  method: string;
  data: Record<string, unknown>;
}

// ==================== Connection State ====================

export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'authenticating'
  | 'authenticated'
  | 'error';

// ==================== Event Callback Types ====================

type EventCallback<T> = (event: T) => void;
type AnyEventCallback = EventCallback<UnifiedWebSocketEvent>;

function getApiBaseUrl(): string {
  return (
    import.meta.env.VITE_API_URL || 'http://localhost:8000/api/'
  ).replace(/\/+$/, '');
}

function resolveCentrifugoWsUrl(wsUrl: string): string {
  if (/^wss?:\/\//i.test(wsUrl)) {
    return wsUrl;
  }
  const normalizedPath = wsUrl.startsWith('/') ? wsUrl : `/${wsUrl}`;
  const apiBase = getApiBaseUrl();
  try {
    const parsed = new URL(apiBase);
    const proto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${parsed.host}${normalizedPath}`;
  } catch {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}${normalizedPath}`;
  }
}

function extractUserFromClientInfo(
  rawUser: string,
  info: unknown
): UserData | null {
  if (info && typeof info === 'object') {
    const obj = info as Partial<UserData>;
    if (typeof obj.id === 'number' && typeof obj.name === 'string') {
      return {
        id: obj.id,
        name: obj.name,
        avatar: obj.avatar ?? null,
      };
    }
  }
  const parsedId = Number(rawUser);
  if (!Number.isNaN(parsedId) && parsedId > 0) {
    return { id: parsedId, name: `User ${parsedId}`, avatar: null };
  }
  return null;
}

// ==================== Unified WebSocket Service ====================

class UnifiedWebSocketService {
  private static instance: UnifiedWebSocketService;

  private client: Centrifuge | null = null;
  private connectionState: ConnectionState = 'disconnected';
  private token: string | null = null;
  private currentUser: UserData | null = null;
  private userChannelName = '';
  private globalChannelName = 'global:presence';
  private isRefreshingToken = false;
  private isExplicitlyDisconnected = false;
  private connectRunId = 0;

  // Active Centrifugo subscriptions
  private globalSub: Subscription | null = null;
  private userSub: Subscription | null = null;
  private roomSubs: Map<number, Subscription> = new Map();

  // Event callbacks organized by namespace
  private callbacks: Map<string, Set<AnyEventCallback>> = new Map();

  // Track desired rooms & active huddle
  private subscribedRooms: Set<number> = new Set();
  private activeHuddleRoom: number | null = null;

  // RPC queue while connecting
  private rpcQueue: QueuedRpc[] = [];

  // State change listeners
  private stateListeners: Set<(state: ConnectionState) => void> = new Set();

  private constructor() {
    this.setupWindowListeners();
  }

  static getInstance(): UnifiedWebSocketService {
    if (!UnifiedWebSocketService.instance) {
      UnifiedWebSocketService.instance = new UnifiedWebSocketService();
    }
    return UnifiedWebSocketService.instance;
  }

  // ==================== Dynamic Token Getter & Refresher ====================

  getToken(): string | null {
    if (this.token) return this.token;
    const cookieToken = getCookie('access_token');
    if (cookieToken) {
      this.token = cookieToken;
      return cookieToken;
    }
    return null;
  }

  private async refreshAuthToken(): Promise<string | null> {
    if (this.isRefreshingToken) return null;
    this.isRefreshingToken = true;

    try {
      const refreshToken = getCookie('refresh_token');
      if (!refreshToken) return null;

      const url = `${getApiBaseUrl()}/accounts/refresh_token/`;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh: refreshToken }),
      });

      if (!response.ok) return null;

      const data = await response.json();
      if (data && data.access) {
        setCookie('access_token', data.access, { expires: 1 });
        if (data.refresh) {
          setCookie('refresh_token', data.refresh, { expires: 7 });
        }
        this.token = data.access;
        return data.access;
      }
      return null;
    } catch (e) {
      console.error('Failed to refresh auth token:', e);
      return null;
    } finally {
      this.isRefreshingToken = false;
    }
  }

  private async fetchRealtimeToken(
    retryOn401 = true
  ): Promise<RealtimeTokenPayload | null> {
    const accessToken = this.getToken();
    if (!accessToken) return null;

    const url = `${getApiBaseUrl()}/chat/realtime-token/`;
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (response.status === 401 && retryOn401) {
      const refreshed = await this.refreshAuthToken();
      if (refreshed) {
        return this.fetchRealtimeToken(false);
      }
      return null;
    }

    if (!response.ok) {
      throw new Error(`Realtime token request failed: HTTP ${response.status}`);
    }

    return (await response.json()) as RealtimeTokenPayload;
  }

  // ==================== Connection Management ====================

  private setupWindowListeners(): void {
    if (typeof window === 'undefined') return;

    window.addEventListener('online', () => {
      if (!this.isExplicitlyDisconnected && this.client) {
        this.client.connect();
      }
    });

    window.addEventListener('beforeunload', () => {
      if (this.activeHuddleRoom) {
        void this.callRpc('huddle.leave', { room_id: this.activeHuddleRoom });
      }
    });
  }

  getConnectionState(): ConnectionState {
    return this.connectionState;
  }

  isConnected(): boolean {
    return this.connectionState === 'authenticated';
  }

  private setConnectionState(state: ConnectionState): void {
    if (this.connectionState !== state) {
      this.connectionState = state;
      this.stateListeners.forEach(listener => {
        try {
          listener(state);
        } catch (e) {
          console.error('Error in state listener:', e);
        }
      });
    }
  }

  onConnectionStateChange(
    listener: (state: ConnectionState) => void
  ): () => void {
    this.stateListeners.add(listener);
    listener(this.connectionState);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  connect(token: string): void {
    this.token = token;
    this.isExplicitlyDisconnected = false;

    if (
      this.client &&
      (this.connectionState === 'authenticated' ||
        this.connectionState === 'connecting' ||
        this.connectionState === 'authenticating')
    ) {
      return;
    }

    void this.initCentrifuge();
  }

  private async initCentrifuge(): Promise<void> {
    const runId = ++this.connectRunId;
    this.setConnectionState('connecting');

    try {
      const payload = await this.fetchRealtimeToken();
      if (runId !== this.connectRunId || this.isExplicitlyDisconnected) {
        return;
      }

      if (!payload || !payload.enabled || !payload.token) {
        this.setConnectionState('error');
        return;
      }

      this.currentUser = payload.user;
      this.userChannelName = payload.user_channel;
      this.globalChannelName = payload.global_channel || 'global:presence';

      this.teardownClientOnly();

      const wsUrl = resolveCentrifugoWsUrl(payload.ws_url);
      const client = new Centrifuge(wsUrl, {
        token: payload.token,
        getToken: async () => {
          const refreshed = await this.fetchRealtimeToken();
          if (!refreshed?.enabled || !refreshed.token) {
            throw new Error('Unable to refresh Centrifugo token');
          }
          return refreshed.token;
        },
        minReconnectDelay: 500,
        maxReconnectDelay: 10_000,
      });

      client.on('connecting', () => {
        if (this.client === client) {
          this.setConnectionState('connecting');
        }
      });

      client.on('connected', () => {
        if (this.client !== client) return;
        this.setConnectionState('authenticated');
        this.attachCoreSubscriptions();
        this.resubscribeRooms();
        this.flushRpcQueue();
      });

      client.on('disconnected', () => {
        if (this.client !== client) return;
        this.setConnectionState('disconnected');
      });

      client.on('error', ctx => {
        if (import.meta.env.DEV) {
          console.warn('Centrifugo client error:', ctx);
        }
      });

      this.client = client;
      this.setConnectionState('authenticating');
      client.connect();
    } catch (e) {
      if (runId !== this.connectRunId) return;
      console.error('Failed to initialize Centrifugo:', e);
      this.setConnectionState('error');
    }
  }

  private teardownClientOnly(): void {
    const prev = this.client;
    this.client = null;
    this.globalSub = null;
    this.userSub = null;
    this.roomSubs.clear();

    if (prev) {
      try {
        prev.disconnect();
      } catch {
        // ignore teardown errors
      }
    }
  }

  disconnect(): void {
    this.isExplicitlyDisconnected = true;
    this.connectRunId++;

    if (this.activeHuddleRoom) {
      void this.callRpc('huddle.leave', { room_id: this.activeHuddleRoom });
    }

    this.teardownClientOnly();
    this.subscribedRooms.clear();
    this.activeHuddleRoom = null;
    this.rpcQueue = [];
    this.setConnectionState('disconnected');
  }

  reconnect(): void {
    const activeToken = this.getToken();
    if (!activeToken) return;
    this.isExplicitlyDisconnected = false;
    this.teardownClientOnly();
    void this.initCentrifuge();
  }

  // ==================== Core Subscriptions ====================

  private attachCoreSubscriptions(): void {
    if (!this.client) return;

    // 1. Global presence channel
    if (!this.globalSub && this.globalChannelName) {
      const sub =
        this.client.getSubscription(this.globalChannelName) ??
        this.client.newSubscription(this.globalChannelName);

      sub.on('subscribed', () => {
        void this.emitGlobalPresenceSnapshot(sub);
      });

      sub.on('join', (ctx: JoinContext) => {
        const uid = Number(ctx.info.user);
        if (!Number.isNaN(uid) && uid !== this.currentUser?.id) {
          this.handleIncomingEvent({
            type: 'global.user_online',
            user_id: uid,
          });
        }
      });

      sub.on('leave', (ctx: LeaveContext) => {
        const uid = Number(ctx.info.user);
        if (!Number.isNaN(uid) && uid !== this.currentUser?.id) {
          this.handleIncomingEvent({
            type: 'global.user_offline',
            user_id: uid,
          });
        }
      });

      this.globalSub = sub;
      sub.subscribe();
    }

    // 2. Personal user channel (notifications, room invites, WebRTC signals)
    if (!this.userSub && this.userChannelName) {
      const sub =
        this.client.getSubscription(this.userChannelName) ??
        this.client.newSubscription(this.userChannelName);

      sub.on('publication', (ctx: PublicationContext) => {
        if (ctx.data && typeof ctx.data === 'object') {
          this.handleIncomingEvent(ctx.data as UnifiedWebSocketEvent);
        }
      });

      this.userSub = sub;
      sub.subscribe();
    }
  }

  private async emitGlobalPresenceSnapshot(sub: Subscription): Promise<void> {
    try {
      const presenceResult = await sub.presence();
      const onlineIds = new Set<number>();
      for (const clientInfo of Object.values(presenceResult.clients)) {
        const uid = Number(clientInfo.user);
        if (!Number.isNaN(uid) && uid > 0) {
          onlineIds.add(uid);
        }
      }
      if (this.currentUser) {
        onlineIds.add(this.currentUser.id);
        this.handleIncomingEvent({
          type: 'auth.success',
          user: this.currentUser,
          online_users: Array.from(onlineIds),
        });
      } else {
        this.handleIncomingEvent({
          type: 'global.online_users',
          online_users: Array.from(onlineIds),
        });
      }
    } catch (e) {
      if (import.meta.env.DEV) {
        console.warn('Failed to fetch global presence:', e);
      }
      if (this.currentUser) {
        this.handleIncomingEvent({
          type: 'auth.success',
          user: this.currentUser,
          online_users: [this.currentUser.id],
        });
      }
    }
  }

  // ==================== Room Subscriptions ====================

  private attachRoomSubscription(roomId: number): void {
    if (!this.client || this.roomSubs.has(roomId)) return;

    const channel = `chat:room_${roomId}`;
    const sub =
      this.client.getSubscription(channel) ??
      this.client.newSubscription(channel);

    sub.on('subscribed', (ctx: SubscribedContext) => {
      void this.handleRoomSubscribed(roomId, sub, ctx);
    });

    sub.on('publication', (ctx: PublicationContext) => {
      if (!ctx.data || typeof ctx.data !== 'object') return;
      const event = ctx.data as UnifiedWebSocketEvent;
      if (
        event.type === 'huddle.sfu_track_added' &&
        event.user_id === this.currentUser?.id
      ) {
        return;
      }
      this.handleIncomingEvent(event);
    });

    sub.on('join', (ctx: JoinContext) => {
      const user = extractUserFromClientInfo(ctx.info.user, ctx.info.chanInfo ?? ctx.info.connInfo);
      if (user) {
        this.handleIncomingEvent({
          type: 'chat.presence_update',
          room_id: roomId,
          action: 'join',
          user,
        });
      }
    });

    sub.on('leave', (ctx: LeaveContext) => {
      const user = extractUserFromClientInfo(ctx.info.user, ctx.info.chanInfo ?? ctx.info.connInfo);
      if (user) {
        this.handleIncomingEvent({
          type: 'chat.presence_update',
          room_id: roomId,
          action: 'leave',
          user,
        });
      }
    });

    sub.on('error', ctx => {
      if (import.meta.env.DEV) {
        console.warn(`Room ${roomId} subscription error:`, ctx);
      }
    });

    this.roomSubs.set(roomId, sub);
    sub.subscribe();
  }

  private async handleRoomSubscribed(
    roomId: number,
    sub: Subscription,
    ctx: SubscribedContext
  ): Promise<void> {
    let users: UserData[] = [];
    try {
      const presenceResult = await sub.presence();
      const byId = new Map<number, UserData>();
      for (const clientInfo of Object.values(presenceResult.clients)) {
        const u = extractUserFromClientInfo(
          clientInfo.user,
          clientInfo.chanInfo ?? clientInfo.connInfo
        );
        if (u) {
          byId.set(u.id, u);
        }
      }
      users = Array.from(byId.values());
    } catch {
      if (this.currentUser) {
        users = [this.currentUser];
      }
    }

    const totalCount = users.length;
    const truncated = totalCount > 50;
    const presence: PresenceState = {
      count: totalCount,
      users: truncated ? users.slice(0, 50) : users,
      truncated,
    };

    this.handleIncomingEvent({
      type: 'chat.subscribed',
      room_id: roomId,
      presence,
    });

    // Hydrate initial room state returned by Django's subscribe proxy
    if (ctx.data && typeof ctx.data === 'object') {
      const initData = ctx.data as {
        collab_state?: string | null;
        cursor_state?: Record<number, CursorPosition>;
        huddle_participants?: HuddleParticipant[];
      };

      if (typeof initData.collab_state === 'string') {
        this.handleIncomingEvent({
          type: 'chat.collab_state',
          room_id: roomId,
          content: initData.collab_state,
        });
      }
      if (
        initData.cursor_state &&
        Object.keys(initData.cursor_state).length > 0
      ) {
        this.handleIncomingEvent({
          type: 'chat.cursor_state',
          room_id: roomId,
          cursors: initData.cursor_state,
        });
      }
      if (
        Array.isArray(initData.huddle_participants) &&
        initData.huddle_participants.length > 0
      ) {
        this.handleIncomingEvent({
          type: 'chat.huddle_participants',
          room_id: roomId,
          participants: initData.huddle_participants,
        });
      }
    }
  }

  private resubscribeRooms(): void {
    this.subscribedRooms.forEach(roomId => {
      this.attachRoomSubscription(roomId);
    });

    if (this.activeHuddleRoom) {
      this.joinHuddle(this.activeHuddleRoom);
    }
  }

  subscribeToRoom(roomId: number): void {
    this.subscribedRooms.add(roomId);
    if (this.connectionState === 'authenticated') {
      this.attachRoomSubscription(roomId);
    }
  }

  unsubscribeFromRoom(roomId: number): void {
    this.subscribedRooms.delete(roomId);
    const sub = this.roomSubs.get(roomId);
    if (sub) {
      this.roomSubs.delete(roomId);
      try {
        sub.unsubscribe();
        this.client?.removeSubscription(sub);
      } catch {
        // ignore teardown errors
      }
      this.handleIncomingEvent({ type: 'chat.unsubscribed', room_id: roomId });
    }
  }

  getSubscribedRooms(): number[] {
    return Array.from(this.subscribedRooms);
  }

  isSubscribedToRoom(roomId: number): boolean {
    return this.subscribedRooms.has(roomId);
  }

  // ==================== Event Dispatching ====================

  private handleIncomingEvent(data: UnifiedWebSocketEvent): void {
    const eventType = data.type;
    if (!eventType) return;

    this.emit(eventType, data);

    const namespace = eventType.split('.')[0];
    if (namespace !== eventType) {
      this.emit(`${namespace}.*`, data);
    }

    this.emit('*', data);
  }

  private emit(eventType: string, data: UnifiedWebSocketEvent): void {
    const callbacks = this.callbacks.get(eventType);
    if (callbacks) {
      callbacks.forEach(callback => {
        try {
          callback(data);
        } catch (e) {
          console.error(`Error in callback for ${eventType}:`, e);
        }
      });
    }
  }

  on<T extends UnifiedWebSocketEvent['type']>(
    eventType: T | `${string}.*` | '*',
    callback: EventCallback<Extract<UnifiedWebSocketEvent, { type: T }>>
  ): () => void {
    if (!this.callbacks.has(eventType)) {
      this.callbacks.set(eventType, new Set());
    }
    this.callbacks.get(eventType)!.add(callback as AnyEventCallback);

    return () => {
      const callbacks = this.callbacks.get(eventType);
      if (callbacks) {
        callbacks.delete(callback as AnyEventCallback);
        if (callbacks.size === 0) {
          this.callbacks.delete(eventType);
        }
      }
    };
  }

  off<T extends UnifiedWebSocketEvent['type']>(
    eventType: T | `${string}.*` | '*',
    callback: EventCallback<Extract<UnifiedWebSocketEvent, { type: T }>>
  ): void {
    const callbacks = this.callbacks.get(eventType);
    if (callbacks) {
      callbacks.delete(callback as AnyEventCallback);
      if (callbacks.size === 0) {
        this.callbacks.delete(eventType);
      }
    }
  }

  // ==================== RPC Helper ====================

  private async callRpc(
    method: string,
    data: Record<string, unknown>
  ): Promise<unknown> {
    if (!this.client || this.connectionState !== 'authenticated') {
      this.rpcQueue.push({ method, data });
      return null;
    }

    try {
      const result = await this.client.rpc(method, data);
      const responseData = result?.data;
      if (
        responseData &&
        typeof responseData === 'object' &&
        'type' in responseData
      ) {
        this.handleIncomingEvent(responseData as UnifiedWebSocketEvent);
      }
      return responseData;
    } catch (e) {
      if (import.meta.env.DEV) {
        console.warn(`Centrifugo RPC ${method} failed:`, e);
      }
      return null;
    }
  }

  private flushRpcQueue(): void {
    while (this.rpcQueue.length > 0) {
      const item = this.rpcQueue.shift();
      if (item) {
        void this.callRpc(item.method, item.data);
      }
    }
  }

  send(data: Record<string, unknown>): boolean {
    const method = typeof data.type === 'string' ? data.type : '';
    if (!method) return false;
    void this.callRpc(method, data);
    return this.connectionState === 'authenticated';
  }

  // ==================== Chat Actions ====================

  sendMessage(roomId: number, content: string): void {
    void this.callRpc('chat.send_message', { room_id: roomId, content });
  }

  editMessage(roomId: number, messageId: number, content: string): void {
    void this.callRpc('chat.edit_message', {
      room_id: roomId,
      message_id: messageId,
      content,
    });
  }

  deleteMessage(roomId: number, messageId: number): void {
    void this.callRpc('chat.delete_message', {
      room_id: roomId,
      message_id: messageId,
    });
  }

  sendTypingStatus(roomId: number, isTyping: boolean): void {
    void this.callRpc('chat.typing', {
      room_id: roomId,
      is_typing: isTyping,
    });
  }

  // ==================== Collaboration Actions ====================

  sendCollabUpdate(roomId: number, content: string): void {
    void this.callRpc('chat.collab_update', { room_id: roomId, content });
  }

  sendCursorUpdate(roomId: number, cursor: CursorPosition): void {
    void this.callRpc('chat.cursor_update', { room_id: roomId, cursor });
  }

  // ==================== Huddle Actions ====================

  joinHuddle(roomId: number): void {
    if (this.activeHuddleRoom && this.activeHuddleRoom !== roomId) {
      this.leaveHuddle();
    }
    this.activeHuddleRoom = roomId;
    void this.callRpc('huddle.join', { room_id: roomId }).then(res => {
      if (
        res &&
        typeof res === 'object' &&
        (res as { sfu_upgrade?: boolean }).sfu_upgrade
      ) {
        this.handleIncomingEvent({
          type: 'huddle.sfu_upgrade',
          room_id: roomId,
        });
      }
    });
  }

  leaveHuddle(): void {
    if (!this.activeHuddleRoom) return;
    const roomId = this.activeHuddleRoom;
    this.activeHuddleRoom = null;
    void this.callRpc('huddle.leave', { room_id: roomId });
  }

  sendHuddleSignal(targetId: number, payload: HuddleSignalPayload): void {
    if (!this.activeHuddleRoom) return;
    void this.callRpc('huddle.signal', {
      room_id: this.activeHuddleRoom,
      target_id: targetId,
      payload,
    });
  }

  sendSfuPublish(trackName: string, sdpOffer: string): void {
    if (!this.activeHuddleRoom) return;
    void this.callRpc('huddle.sfu_publish', {
      room_id: this.activeHuddleRoom,
      track_name: trackName,
      sdp_offer: sdpOffer,
    });
  }

  sendSfuSubscribe(): void {
    if (!this.activeHuddleRoom) return;
    void this.callRpc('huddle.sfu_subscribe', {
      room_id: this.activeHuddleRoom,
    });
  }

  sendSfuRenegotiate(sdpAnswer: string): void {
    if (!this.activeHuddleRoom) return;
    void this.callRpc('huddle.sfu_renegotiate', {
      room_id: this.activeHuddleRoom,
      sdp_answer: sdpAnswer,
    });
  }

  getActiveHuddleRoom(): number | null {
    return this.activeHuddleRoom;
  }

  // ==================== Global Actions ====================

  refreshOnlineUsers(): void {
    if (this.globalSub) {
      void this.emitGlobalPresenceSnapshot(this.globalSub);
    } else {
      void this.callRpc('global.refresh', {});
    }
  }
}

// Export singleton instance getter
export const getUnifiedWebSocket = UnifiedWebSocketService.getInstance.bind(
  UnifiedWebSocketService
);

// Export class for type inference
export type { UnifiedWebSocketService };

// Default export
export default UnifiedWebSocketService;
