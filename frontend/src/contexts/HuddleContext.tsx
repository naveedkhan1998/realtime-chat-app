import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useCallback,
  ReactNode,
} from 'react';
import { useAppSelector, useAppDispatch } from '@/app/hooks';
import { getUnifiedWebSocket } from '@/utils/unifiedWebSocket';
import type {
  HuddleSignalEvent,
  ChatHuddleParticipantsEvent,
  HuddleSfuUpgradeEvent,
  HuddleSfuSessionEvent,
  HuddleSfuPublishAnswerEvent,
  HuddleSfuSubscribeOfferEvent,
  HuddleSfuTrackAddedEvent,
  HuddleSfuRenegotiateCompleteEvent,
} from '@/utils/unifiedWebSocket';
import { useGetIceServersQuery } from '@/services/chatApi';
import {
  setHuddleParticipants,
  selectRoomHuddleParticipants,
} from '@/features/unifiedChatSlice';

interface SfuStats {
  publish?: {
    connectionState: string;
    type: string;
    quality: string;
    bitrate: { out: number };
    audio?: {
      packetsSent?: number;
      bytesSent?: number;
    };
    rtt?: number;
  };
  subscribe?: {
    connectionState: string;
    type: string;
    quality: string;
    bitrate: { in: number };
    audio?: {
      packetsReceived?: number;
      bytesReceived?: number;
      jitter?: number;
      packetLossPercent?: number;
    };
    rtt?: number;
  };
  timestamp?: number;
}

export type VideoQualityTier = '720p' | '360p' | '270p';

interface VideoProfile {
  tier: VideoQualityTier;
  width: number;
  height: number;
  frameRate: number;
  maxBitrate: number;
}

/**
 * Adaptive free-tier video quality profile:
 * - 1-on-1 (P2P over STUN, $0): 720p @ 24fps, capped at 1 Mbps
 * - 3–4 people (Cloudflare SFU): 360p @ 20fps, capped at 450 kbps
 * - 5+ people (Cloudflare SFU): 270p @ 15fps, capped at 250 kbps
 */
function getVideoProfile(participantCount: number): VideoProfile {
  if (participantCount <= 2) {
    return {
      tier: '720p',
      width: 1280,
      height: 720,
      frameRate: 24,
      maxBitrate: 1_000_000,
    };
  }
  if (participantCount <= 4) {
    return {
      tier: '360p',
      width: 640,
      height: 360,
      frameRate: 20,
      maxBitrate: 450_000,
    };
  }
  return {
    tier: '270p',
    width: 480,
    height: 270,
    frameRate: 15,
    maxBitrate: 250_000,
  };
}

async function applyVideoBitrateCap(
  pc: RTCPeerConnection,
  profile: VideoProfile
): Promise<void> {
  const videoSender = pc
    .getSenders()
    .find(sender => sender.track?.kind === 'video');
  if (!videoSender) return;
  try {
    const params = videoSender.getParameters();
    if (!params.encodings || params.encodings.length === 0) {
      params.encodings = [{}];
    }
    params.encodings[0].maxBitrate = profile.maxBitrate;
    params.encodings[0].maxFramerate = profile.frameRate;
    params.degradationPreference = 'maintain-framerate';
    await videoSender.setParameters(params);
  } catch {
    // Some browsers ignore setParameters before negotiation settles
  }
}

interface HuddleContextType {
  isHuddleActive: boolean;
  huddleChatId: number | null;
  startHuddle: (
    chatId: number,
    options?: { withVideo?: boolean }
  ) => Promise<void>;
  stopHuddle: () => void;
  remoteStreams: Array<{ userId: number; stream: MediaStream }>;
  localVideoStream: MediaStream | null;
  isCameraOn: boolean;
  toggleCamera: () => Promise<void>;
  videoQualityTier: VideoQualityTier;
  connectionDetails: Record<number, any>;
  isUsingSfu: boolean;
  sfuStats: SfuStats | null;
  isMuted: boolean;
  toggleMute: () => void;
  isDeafened: boolean;
  toggleDeafen: () => void;
  speakingUserIds: number[];
  volumeLevels: Record<number, number>;
}

const HuddleContext = createContext<HuddleContextType | undefined>(undefined);

export function useHuddle() {
  const context = useContext(HuddleContext);
  if (!context) {
    throw new Error('useHuddle must be used within a HuddleProvider');
  }
  return context;
}

function HiddenHuddleAudio({
  stream,
  isDeafened,
}: {
  stream: MediaStream;
  isDeafened: boolean;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.srcObject = stream;
      audioRef.current.muted = isDeafened;
    }
  }, [stream, isDeafened]);
  return <audio ref={audioRef} autoPlay playsInline muted={isDeafened} />;
}

export function HuddleProvider({ children }: { children: ReactNode }) {
  const dispatch = useAppDispatch();
  const [isHuddleActive, setIsHuddleActive] = useState(false);
  const [huddleChatId, setHuddleChatId] = useState<number | null>(null);
  const user = useAppSelector(state => state.auth.user);
  const accessToken = useAppSelector(state => state.auth.accessToken);

  // We need to access the participants of the *huddle chat*, not necessarily the active chat.
  const huddleParticipants = useAppSelector(state =>
    huddleChatId ? selectRoomHuddleParticipants(state, huddleChatId) : []
  );

  const { data: iceServers } = useGetIceServersQuery();

  const localStreamRef = useRef<MediaStream | null>(null);
  const localAudioRef = useRef<HTMLAudioElement | null>(null);
  const peersRef = useRef<Map<number, RTCPeerConnection>>(new Map());
  const remoteStreamsRef = useRef<Map<number, MediaStream>>(new Map());
  const [remoteStreams, setRemoteStreams] = useState<
    Array<{ userId: number; stream: MediaStream }>
  >([]);
  const [connectionDetails, setConnectionDetails] = useState<
    Record<number, any>
  >({});
  const huddleJoinTimeRef = useRef<number>(0);

  // Audio & video controls & active speaker detection
  const [isMuted, setIsMuted] = useState(false);
  const [isDeafened, setIsDeafened] = useState(false);
  const [isCameraOn, setIsCameraOn] = useState(false);
  const [localVideoStream, setLocalVideoStream] = useState<MediaStream | null>(
    null
  );
  const [speakingUserIds, setSpeakingUserIds] = useState<number[]>([]);
  const [volumeLevels, setVolumeLevels] = useState<Record<number, number>>({});
  const audioContextRef = useRef<AudioContext | null>(null);
  const analysersRef = useRef<Map<number, AnalyserNode>>(new Map());

  const videoProfile = getVideoProfile(Math.max(huddleParticipants.length, 2));
  const videoProfileRef = useRef<VideoProfile>(videoProfile);
  videoProfileRef.current = videoProfile;

  // SFU state
  const [isUsingSfu, setIsUsingSfu] = useState(false);
  const sfuSessionIdRef = useRef<string | null>(null);
  const sfuPublishPcRef = useRef<RTCPeerConnection | null>(null);
  const sfuSubscribePcRef = useRef<RTCPeerConnection | null>(null);
  const sfuMidToUserRef = useRef<Map<string, number>>(new Map());
  const [sfuStats, setSfuStats] = useState<SfuStats | null>(null);
  const sfuPrevStatsRef = useRef<{
    publish?: { bytesSent: number; timestamp: number };
    subscribe?: { bytesReceived: number; timestamp: number };
  }>({});
  // SFU negotiation lock - prevents concurrent subscribe requests
  const sfuSubscribeNegotiatingRef = useRef<boolean>(false);
  const sfuSubscribePendingRef = useRef<boolean>(false);

  const refreshRemoteStreams = useCallback(() => {
    const list = Array.from(remoteStreamsRef.current.entries()).map(
      ([userId, stream]) => ({ userId, stream })
    );
    setRemoteStreams(list);

    // Attach analysers for remote audio streams
    if (
      audioContextRef.current &&
      audioContextRef.current.state === 'running'
    ) {
      list.forEach(({ userId, stream }) => {
        if (
          !analysersRef.current.has(userId) &&
          stream.getAudioTracks().length > 0
        ) {
          try {
            const source =
              audioContextRef.current!.createMediaStreamSource(stream);
            const analyser = audioContextRef.current!.createAnalyser();
            analyser.fftSize = 256;
            analyser.smoothingTimeConstant = 0.4;
            source.connect(analyser);
            analysersRef.current.set(userId, analyser);
          } catch {
            // Already connected or transient audio context error
          }
        }
      });
    }
  }, []);

  // Real-time active speaker & volume analyzer
  useEffect(() => {
    if (!isHuddleActive) {
      setSpeakingUserIds([]);
      setVolumeLevels({});
      return;
    }

    const interval = setInterval(() => {
      if (!audioContextRef.current) return;
      const activeSpeakers: number[] = [];
      const volumes: Record<number, number> = {};

      analysersRef.current.forEach((analyser, uId) => {
        if (user && uId === user.id && isMuted) {
          volumes[uId] = 0;
          return;
        }

        const dataArray = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(dataArray);
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) {
          sum += dataArray[i];
        }
        const avg = sum / dataArray.length;
        const normalized = Math.min(100, Math.round((avg / 128) * 100));
        volumes[uId] = normalized;

        if (normalized > 10) {
          activeSpeakers.push(uId);
        }
      });

      setSpeakingUserIds(prev => {
        if (
          prev.length === activeSpeakers.length &&
          prev.every(id => activeSpeakers.includes(id))
        ) {
          return prev;
        }
        return activeSpeakers;
      });
      setVolumeLevels(volumes);
    }, 100);

    return () => clearInterval(interval);
  }, [isHuddleActive, isMuted, user]);

  // Listen for huddle participants from unified WebSocket across any room
  useEffect(() => {
    const ws = getUnifiedWebSocket();
    const handleParticipants = (event: ChatHuddleParticipantsEvent) => {
      dispatch(
        setHuddleParticipants({
          roomId: event.room_id,
          participants: event.participants,
        })
      );
    };
    const unsubscribe = ws.on('chat.huddle_participants', handleParticipants);
    return () => {
      unsubscribe();
    };
  }, [dispatch]);

  const prevStatsRef = useRef<
    Map<number, { bytesSent: number; bytesReceived: number; timestamp: number }>
  >(new Map());

  const checkConnectionStats = useCallback(
    async (pc: RTCPeerConnection, peerId: number) => {
      try {
        const stats = await pc.getStats();
        let activePair: any = null;
        const candidatePairs: any[] = [];
        let audioInbound: any = null;
        let audioOutbound: any = null;
        let transportStats: any = null;

        stats.forEach(report => {
          if (report.type === 'transport') {
            transportStats = report;
            if (report.selectedCandidatePairId) {
              activePair = stats.get(report.selectedCandidatePairId);
            }
          }
          if (report.type === 'candidate-pair') {
            const local = stats.get(report.localCandidateId);
            const remote = stats.get(report.remoteCandidateId);
            candidatePairs.push({
              id: report.id,
              state: report.state,
              selected: report.selected,
              nominated: report.nominated,
              priority: report.priority,
              bytesSent: report.bytesSent,
              bytesReceived: report.bytesReceived,
              currentRoundTripTime: report.currentRoundTripTime,
              availableOutgoingBitrate: report.availableOutgoingBitrate,
              local: local
                ? {
                    type: local.candidateType,
                    protocol: local.protocol,
                    address: `${local.address || local.ip}:${local.port}`,
                    url: local.url,
                    networkType: local.networkType,
                    priority: local.priority,
                  }
                : null,
              remote: remote
                ? {
                    type: remote.candidateType,
                    protocol: remote.protocol,
                    address: `${remote.address || remote.ip}:${remote.port}`,
                    priority: remote.priority,
                  }
                : null,
            });
          }
          if (report.type === 'inbound-rtp' && report.kind === 'audio') {
            audioInbound = {
              packetsReceived: report.packetsReceived,
              packetsLost: report.packetsLost,
              jitter: report.jitter,
              bytesReceived: report.bytesReceived,
              codec: report.codecId ? stats.get(report.codecId) : null,
              timestamp: report.timestamp,
            };
          }
          if (report.type === 'outbound-rtp' && report.kind === 'audio') {
            audioOutbound = {
              packetsSent: report.packetsSent,
              bytesSent: report.bytesSent,
              targetBitrate: report.targetBitrate,
              codec: report.codecId ? stats.get(report.codecId) : null,
              timestamp: report.timestamp,
            };
          }
        });

        if (!activePair) {
          stats.forEach(report => {
            if (report.type === 'candidate-pair' && report.selected) {
              activePair = report;
            }
          });
        }

        // Calculate bitrates
        const prevStats = prevStatsRef.current.get(peerId);
        const now = Date.now();
        let bitrateIn = 0;
        let bitrateOut = 0;

        if (activePair && prevStats) {
          const timeDiff = (now - prevStats.timestamp) / 1000;
          if (timeDiff > 0) {
            bitrateIn =
              ((activePair.bytesReceived - prevStats.bytesReceived) * 8) /
              timeDiff /
              1000; // kbps
            bitrateOut =
              ((activePair.bytesSent - prevStats.bytesSent) * 8) /
              timeDiff /
              1000; // kbps
          }
        }

        if (activePair) {
          prevStatsRef.current.set(peerId, {
            bytesSent: activePair.bytesSent || 0,
            bytesReceived: activePair.bytesReceived || 0,
            timestamp: now,
          });
        }

        if (activePair) {
          const localCandidate = stats.get(activePair.localCandidateId);
          const remoteCandidate = stats.get(activePair.remoteCandidateId);
          let type = 'Unknown';
          let connectionPath = 'unknown';

          const localType = localCandidate?.candidateType;
          const remoteType = remoteCandidate?.candidateType;

          if (localType === 'relay' || remoteType === 'relay') {
            type = 'TURN Relay';
            connectionPath = 'relay';
            if (
              localCandidate?.url?.includes('twilio') ||
              remoteCandidate?.url?.includes('twilio')
            ) {
              type = 'Twilio TURN';
            }
          } else if (localType === 'host' && remoteType === 'host') {
            type = 'Direct (LAN)';
            connectionPath = 'direct';
          } else if (
            localType === 'srflx' ||
            remoteType === 'srflx' ||
            localType === 'prflx' ||
            remoteType === 'prflx'
          ) {
            connectionPath = 'stun';
            if (localCandidate?.url) {
              if (localCandidate.url.includes('google')) type = 'Google STUN';
              else if (localCandidate.url.includes('twilio'))
                type = 'Twilio STUN';
              else type = 'STUN NAT Traversal';
            } else {
              type = 'NAT Traversal (P2P)';
            }
          } else {
            type = `${localType} ↔ ${remoteType}`;
          }

          // Calculate packet loss percentage
          const packetLossPercent =
            audioInbound && audioInbound.packetsReceived > 0
              ? ((audioInbound.packetsLost || 0) /
                  (audioInbound.packetsReceived +
                    (audioInbound.packetsLost || 0))) *
                100
              : 0;

          // Determine connection quality
          const rtt = activePair.currentRoundTripTime
            ? activePair.currentRoundTripTime * 1000
            : null;
          let quality: 'excellent' | 'good' | 'fair' | 'poor' = 'excellent';
          if (rtt !== null) {
            if (rtt > 300 || packetLossPercent > 5) quality = 'poor';
            else if (rtt > 150 || packetLossPercent > 2) quality = 'fair';
            else if (rtt > 50 || packetLossPercent > 0.5) quality = 'good';
          }

          setConnectionDetails(prev => ({
            ...prev,
            [peerId]: {
              type,
              connectionPath,
              quality,
              activePair: {
                local: localCandidate,
                remote: remoteCandidate,
                rtt,
                bytesSent: activePair.bytesSent,
                bytesReceived: activePair.bytesReceived,
                availableOutgoingBitrate: activePair.availableOutgoingBitrate,
              },
              audio: {
                inbound: audioInbound,
                outbound: audioOutbound,
                packetLossPercent,
              },
              bitrate: {
                in: Math.round(bitrateIn * 10) / 10,
                out: Math.round(bitrateOut * 10) / 10,
              },
              transport: transportStats,
              candidatePairs,
              timestamp: now,
            },
          }));
        }
      } catch (e) {
        console.error('Error checking stats:', e);
      }
    },
    []
  );

  // Check SFU connection stats
  const checkSfuStats = useCallback(async () => {
    try {
      const now = Date.now();
      const newStats: SfuStats = { timestamp: now };

      // Check publish connection stats
      if (
        sfuPublishPcRef.current &&
        sfuPublishPcRef.current.connectionState === 'connected'
      ) {
        const stats = await sfuPublishPcRef.current.getStats();
        let activePair: any = null;
        let audioOutbound: any = null;

        stats.forEach(report => {
          if (report.type === 'transport' && report.selectedCandidatePairId) {
            activePair = stats.get(report.selectedCandidatePairId);
          }
          if (
            report.type === 'candidate-pair' &&
            report.selected &&
            !activePair
          ) {
            activePair = report;
          }
          if (report.type === 'outbound-rtp' && report.kind === 'audio') {
            audioOutbound = {
              packetsSent: report.packetsSent,
              bytesSent: report.bytesSent,
            };
          }
        });

        let bitrateOut = 0;
        if (audioOutbound && sfuPrevStatsRef.current.publish) {
          const timeDiff =
            (now - sfuPrevStatsRef.current.publish.timestamp) / 1000;
          if (timeDiff > 0) {
            bitrateOut =
              ((audioOutbound.bytesSent -
                sfuPrevStatsRef.current.publish.bytesSent) *
                8) /
              timeDiff /
              1000;
          }
        }
        if (audioOutbound) {
          sfuPrevStatsRef.current.publish = {
            bytesSent: audioOutbound.bytesSent,
            timestamp: now,
          };
        }

        const rtt = activePair?.currentRoundTripTime
          ? activePair.currentRoundTripTime * 1000
          : undefined;
        let quality: 'excellent' | 'good' | 'fair' | 'poor' = 'excellent';
        if (rtt !== undefined) {
          if (rtt > 300) quality = 'poor';
          else if (rtt > 150) quality = 'fair';
          else if (rtt > 50) quality = 'good';
        }

        newStats.publish = {
          connectionState: sfuPublishPcRef.current.connectionState,
          type: 'Cloudflare SFU (Publish)',
          quality,
          bitrate: { out: Math.round(bitrateOut * 10) / 10 },
          audio: audioOutbound,
          rtt,
        };
      }

      // Check subscribe connection stats
      if (
        sfuSubscribePcRef.current &&
        sfuSubscribePcRef.current.connectionState === 'connected'
      ) {
        const stats = await sfuSubscribePcRef.current.getStats();
        let activePair: any = null;
        let audioInbound: any = null;

        stats.forEach(report => {
          if (report.type === 'transport' && report.selectedCandidatePairId) {
            activePair = stats.get(report.selectedCandidatePairId);
          }
          if (
            report.type === 'candidate-pair' &&
            report.selected &&
            !activePair
          ) {
            activePair = report;
          }
          if (report.type === 'inbound-rtp' && report.kind === 'audio') {
            audioInbound = {
              packetsReceived: report.packetsReceived,
              packetsLost: report.packetsLost,
              bytesReceived: report.bytesReceived,
              jitter: report.jitter,
            };
          }
        });

        let bitrateIn = 0;
        if (audioInbound && sfuPrevStatsRef.current.subscribe) {
          const timeDiff =
            (now - sfuPrevStatsRef.current.subscribe.timestamp) / 1000;
          if (timeDiff > 0) {
            bitrateIn =
              ((audioInbound.bytesReceived -
                sfuPrevStatsRef.current.subscribe.bytesReceived) *
                8) /
              timeDiff /
              1000;
          }
        }
        if (audioInbound) {
          sfuPrevStatsRef.current.subscribe = {
            bytesReceived: audioInbound.bytesReceived,
            timestamp: now,
          };
        }

        const packetLossPercent =
          audioInbound && audioInbound.packetsReceived > 0
            ? ((audioInbound.packetsLost || 0) /
                (audioInbound.packetsReceived +
                  (audioInbound.packetsLost || 0))) *
              100
            : 0;

        const rtt = activePair?.currentRoundTripTime
          ? activePair.currentRoundTripTime * 1000
          : undefined;
        let quality: 'excellent' | 'good' | 'fair' | 'poor' = 'excellent';
        if (rtt !== undefined) {
          if (rtt > 300 || packetLossPercent > 5) quality = 'poor';
          else if (rtt > 150 || packetLossPercent > 2) quality = 'fair';
          else if (rtt > 50 || packetLossPercent > 0.5) quality = 'good';
        }

        newStats.subscribe = {
          connectionState: sfuSubscribePcRef.current.connectionState,
          type: 'Cloudflare SFU (Subscribe)',
          quality,
          bitrate: { in: Math.round(bitrateIn * 10) / 10 },
          audio: { ...audioInbound, packetLossPercent },
          rtt,
        };
      }

      if (newStats.publish || newStats.subscribe) {
        setSfuStats(newStats);
      }
    } catch (e) {
      console.error('Error checking SFU stats:', e);
    }
  }, []);

  // Poll for stats updates (1 second for smooth real-time display)
  useEffect(() => {
    if (!isHuddleActive) return;
    const interval = setInterval(() => {
      if (isUsingSfu) {
        // Check SFU connection stats
        checkSfuStats();
      } else {
        // Check P2P connection stats
        peersRef.current.forEach((pc, peerId) => {
          if (pc.connectionState === 'connected') {
            checkConnectionStats(pc, peerId);
          }
        });
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [isHuddleActive, isUsingSfu, checkConnectionStats, checkSfuStats]);

  const ensurePeerConnection = useCallback(
    (peerId: number, initiator: boolean) => {
      if (peersRef.current.has(peerId)) {
        return peersRef.current.get(peerId)!;
      }
      const pc = new RTCPeerConnection({
        iceServers: iceServers || [{ urls: 'stun:stun.l.google.com:19302' }],
      });
      peersRef.current.set(peerId, pc);

      const ws = getUnifiedWebSocket();

      pc.onicecandidate = event => {
        if (event.candidate) {
          ws.sendHuddleSignal(peerId, {
            type: 'candidate',
            candidate: event.candidate,
          });
        }
      };

      pc.ontrack = event => {
        const existing = remoteStreamsRef.current.get(peerId);
        const tracks = existing
          ? [...existing.getTracks().filter(t => t.id !== event.track.id)]
          : [];
        tracks.push(event.track);
        remoteStreamsRef.current.set(peerId, new MediaStream(tracks));
        event.track.onended = () => refreshRemoteStreams();
        event.track.onmute = () => refreshRemoteStreams();
        event.track.onunmute = () => refreshRemoteStreams();
        refreshRemoteStreams();
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') {
          checkConnectionStats(pc, peerId);
          void applyVideoBitrateCap(pc, videoProfileRef.current);
        }
        if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) {
          pc.close();
          peersRef.current.delete(peerId);
          remoteStreamsRef.current.delete(peerId);
          refreshRemoteStreams();
          setConnectionDetails(prev => {
            const next = { ...prev };
            delete next[peerId];
            return next;
          });
        }
      };

      if (localStreamRef.current) {
        localStreamRef.current
          .getTracks()
          .forEach(track => pc.addTrack(track, localStreamRef.current!));
        void applyVideoBitrateCap(pc, videoProfileRef.current);
      }

      if (initiator) {
        (async () => {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          ws.sendHuddleSignal(peerId, {
            type: 'offer',
            sdp: offer,
          });
        })();
      }

      return pc;
    },
    [iceServers, refreshRemoteStreams, checkConnectionStats]
  );

  const startHuddle = useCallback(
    async (chatId: number, options?: { withVideo?: boolean }) => {
      if (isHuddleActive) return;
      if (!user || !accessToken) return;

      const withVideo = Boolean(options?.withVideo);
      const profile = videoProfileRef.current;

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: true,
          video: withVideo
            ? {
                width: { ideal: profile.width },
                height: { ideal: profile.height },
                frameRate: { ideal: profile.frameRate, max: profile.frameRate },
                facingMode: 'user',
              }
            : false,
        });
        localStreamRef.current = stream;
        if (localAudioRef.current) {
          localAudioRef.current.srcObject = stream;
        }
        const videoTracks = stream.getVideoTracks();
        if (videoTracks.length > 0) {
          setIsCameraOn(true);
          setLocalVideoStream(new MediaStream([videoTracks[0]]));
        } else {
          setIsCameraOn(false);
          setLocalVideoStream(null);
        }

        // Initialize Web Audio API for active speaker detection
        const AudioContextClass =
          window.AudioContext || (window as any).webkitAudioContext;
        if (AudioContextClass) {
          try {
            const ctx = new AudioContextClass();
            if (ctx.state === 'suspended') {
              await ctx.resume();
            }
            audioContextRef.current = ctx;
            const source = ctx.createMediaStreamSource(stream);
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 256;
            analyser.smoothingTimeConstant = 0.4;
            source.connect(analyser);
            if (user) {
              analysersRef.current.set(user.id, analyser);
            }
          } catch (e) {
            console.warn('Could not initialize audio analyzer:', e);
          }
        }

        // Join huddle via unified WebSocket (no separate connection needed)
        const ws = getUnifiedWebSocket();
        ws.joinHuddle(chatId);

        setIsHuddleActive(true);
        setHuddleChatId(chatId);
        huddleJoinTimeRef.current = Date.now();
        setIsMuted(false);
        setIsDeafened(false);
      } catch (error) {
        console.error('❌ Failed to start huddle:', error);
        alert(
          'Failed to access microphone. Please check your browser audio permissions.'
        );
      }
    },
    [isHuddleActive, user, accessToken]
  );

  const toggleMute = useCallback(() => {
    setIsMuted(prev => {
      const next = !prev;
      if (localStreamRef.current) {
        localStreamRef.current.getAudioTracks().forEach(track => {
          track.enabled = !next;
        });
      }
      return next;
    });
  }, []);

  const toggleCamera = useCallback(async () => {
    if (!isHuddleActive || !localStreamRef.current) return;

    const currentVideoTracks = localStreamRef.current.getVideoTracks();

    // Turning camera OFF: stop hardware capture & send null track to save bandwidth
    if (isCameraOn && currentVideoTracks.length > 0) {
      currentVideoTracks.forEach(track => {
        track.stop();
        localStreamRef.current?.removeTrack(track);
      });

      if (isUsingSfu && sfuPublishPcRef.current) {
        const videoSender = sfuPublishPcRef.current
          .getSenders()
          .find(s => s.track?.kind === 'video');
        if (videoSender) {
          await videoSender.replaceTrack(null).catch(() => {});
        }
      } else {
        for (const pc of peersRef.current.values()) {
          const videoSender = pc
            .getSenders()
            .find(s => s.track?.kind === 'video');
          if (videoSender) {
            await videoSender.replaceTrack(null).catch(() => {});
          }
        }
      }

      setIsCameraOn(false);
      setLocalVideoStream(null);
      return;
    }

    // Turning camera ON with adaptive free-tier constraints
    const profile = videoProfileRef.current;
    try {
      const videoStream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: profile.width },
          height: { ideal: profile.height },
          frameRate: { ideal: profile.frameRate, max: profile.frameRate },
          facingMode: 'user',
        },
      });
      const videoTrack = videoStream.getVideoTracks()[0];
      if (!videoTrack) return;

      localStreamRef.current.addTrack(videoTrack);
      setIsCameraOn(true);
      setLocalVideoStream(new MediaStream([videoTrack]));

      const ws = getUnifiedWebSocket();

      if (isUsingSfu && sfuPublishPcRef.current) {
        const pc = sfuPublishPcRef.current;
        const existingSender = pc
          .getSenders()
          .find(
            s =>
              s.track?.kind === 'video' ||
              pc
                .getTransceivers()
                .some(
                  t =>
                    t.sender === s &&
                    t.receiver.track?.kind === 'video'
                )
          );
        if (existingSender) {
          await existingSender.replaceTrack(videoTrack);
          await applyVideoBitrateCap(pc, profile);
        } else {
          pc.addTrack(videoTrack, localStreamRef.current);
          await applyVideoBitrateCap(pc, profile);
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          ws.sendSfuPublish('video', offer.sdp || '');
        }
      } else {
        for (const [peerId, pc] of peersRef.current.entries()) {
          const existingSender = pc
            .getSenders()
            .find(
              s =>
                s.track?.kind === 'video' ||
                pc
                  .getTransceivers()
                  .some(
                    t =>
                      t.sender === s &&
                      t.receiver.track?.kind === 'video'
                  )
            );
          if (existingSender) {
            await existingSender.replaceTrack(videoTrack);
            await applyVideoBitrateCap(pc, profile);
          } else {
            pc.addTrack(videoTrack, localStreamRef.current);
            await applyVideoBitrateCap(pc, profile);
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            ws.sendHuddleSignal(peerId, { type: 'offer', sdp: offer });
          }
        }
      }
    } catch (err) {
      console.error('Failed to enable camera:', err);
      alert(
        'Could not access camera. Please check your browser camera permissions.'
      );
    }
  }, [isCameraOn, isHuddleActive, isUsingSfu]);

  // Dynamically adapt camera constraints & bitrate cap when group size changes
  useEffect(() => {
    if (!isHuddleActive || !isCameraOn || !localStreamRef.current) return;
    const videoTrack = localStreamRef.current.getVideoTracks()[0];
    if (!videoTrack) return;

    void videoTrack
      .applyConstraints({
        width: { ideal: videoProfile.width },
        height: { ideal: videoProfile.height },
        frameRate: { ideal: videoProfile.frameRate, max: videoProfile.frameRate },
      })
      .catch(() => {});

    if (isUsingSfu && sfuPublishPcRef.current) {
      void applyVideoBitrateCap(sfuPublishPcRef.current, videoProfile);
    } else {
      peersRef.current.forEach(pc => {
        void applyVideoBitrateCap(pc, videoProfile);
      });
    }
  }, [isHuddleActive, isCameraOn, isUsingSfu, videoProfile]);

  const toggleDeafen = useCallback(() => {
    setIsDeafened(prev => {
      const next = !prev;
      if (next && !isMuted) {
        toggleMute();
      }
      return next;
    });
  }, [isMuted, toggleMute]);

  const stopHuddle = useCallback(() => {
    if (isHuddleActive) {
      const ws = getUnifiedWebSocket();
      ws.leaveHuddle();
    }
    // Clean up P2P connections
    peersRef.current.forEach(pc => pc.close());
    peersRef.current.clear();

    // Clean up SFU connections
    if (sfuPublishPcRef.current) {
      sfuPublishPcRef.current.close();
      sfuPublishPcRef.current = null;
    }
    if (sfuSubscribePcRef.current) {
      sfuSubscribePcRef.current.close();
      sfuSubscribePcRef.current = null;
    }
    sfuSessionIdRef.current = null;
    sfuMidToUserRef.current.clear();
    setIsUsingSfu(false);
    setSfuStats(null);
    sfuPrevStatsRef.current = {};

    remoteStreamsRef.current.clear();
    refreshRemoteStreams();
    setConnectionDetails({});

    // Teardown Web Audio API
    if (audioContextRef.current) {
      audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }
    analysersRef.current.clear();
    setIsMuted(false);
    setIsDeafened(false);
    setIsCameraOn(false);
    setLocalVideoStream(null);
    setSpeakingUserIds([]);
    setVolumeLevels({});

    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach(track => track.stop());
      localStreamRef.current = null;
    }
    if (localAudioRef.current) {
      localAudioRef.current.srcObject = null;
    }
    setIsHuddleActive(false);
    setHuddleChatId(null);
  }, [isHuddleActive, refreshRemoteStreams]);

  const handleHuddleSignal = useCallback(
    async (event: HuddleSignalEvent) => {
      if (!isHuddleActive || !user) return;
      const { from, payload } = event;
      if (!payload || from.id === user.id) return;
      const pc = ensurePeerConnection(from.id, false);
      if (!pc) return;
      if (payload.type === 'offer' && payload.sdp) {
        await pc.setRemoteDescription(payload.sdp);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        getUnifiedWebSocket().sendHuddleSignal(from.id, {
          type: 'answer',
          sdp: answer,
        });
      } else if (payload.type === 'answer' && payload.sdp) {
        await pc.setRemoteDescription(payload.sdp);
      } else if (payload.type === 'candidate' && payload.candidate) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
        } catch (err) {
          console.error('Failed to add ICE candidate', err);
        }
      }
    },
    [ensurePeerConnection, isHuddleActive, user]
  );

  // Listen for huddle signals from unified WebSocket
  useEffect(() => {
    const ws = getUnifiedWebSocket();
    const unsubscribe = ws.on('huddle.signal', handleHuddleSignal);
    return () => {
      unsubscribe();
    };
  }, [handleHuddleSignal]);

  // ==================== SFU Upgrade Handling ====================

  const switchToSfu = useCallback(async () => {
    if (isUsingSfu) return; // Already on SFU

    console.log('🔄 Upgrading to SFU mode');

    // Close all P2P connections
    peersRef.current.forEach(pc => pc.close());
    peersRef.current.clear();
    remoteStreamsRef.current.clear();
    refreshRemoteStreams();
    setConnectionDetails({});

    setIsUsingSfu(true);

    // Create SFU publish connection for local audio
    // Server will create the session automatically
    if (localStreamRef.current) {
      await publishToSfu();
    }

    // Subscribe to remote tracks after a short delay to let others publish
    setTimeout(() => {
      subscribeToSfu();
    }, 1000);
  }, [isUsingSfu, refreshRemoteStreams]);

  const publishToSfu = useCallback(async () => {
    if (!localStreamRef.current) return;

    console.log('📤 Publishing audio to SFU');
    const ws = getUnifiedWebSocket();
    const pc = new RTCPeerConnection({
      iceServers: iceServers || [{ urls: 'stun:stun.cloudflare.com:3478' }],
    });
    sfuPublishPcRef.current = pc;

    // ICE gathering logging
    pc.onicecandidate = event => {
      if (event.candidate) {
        console.log('📍 SFU Publish ICE candidate:', event.candidate.type);
      }
    };

    pc.oniceconnectionstatechange = () => {
      console.log('📡 SFU Publish ICE state:', pc.iceConnectionState);
    };

    pc.onconnectionstatechange = () => {
      console.log('🔗 SFU Publish connection state:', pc.connectionState);
    };

    // Add all local tracks (audio + video if camera is on)
    localStreamRef.current.getTracks().forEach(track => {
      pc.addTrack(track, localStreamRef.current!);
    });
    await applyVideoBitrateCap(pc, videoProfileRef.current);

    // Create offer and send to server (server manages session)
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    const hasVideo = localStreamRef.current.getVideoTracks().length > 0;
    ws.sendSfuPublish(hasVideo ? 'av' : 'audio', offer.sdp || '');
  }, [iceServers]);

  const subscribeToSfu = useCallback(async () => {
    // Check if we're already negotiating
    if (sfuSubscribeNegotiatingRef.current) {
      console.log('📥 SFU subscription already in progress, queuing request');
      sfuSubscribePendingRef.current = true;
      return;
    }

    console.log('📥 Requesting subscription to SFU remote tracks');
    sfuSubscribeNegotiatingRef.current = true;
    sfuSubscribePendingRef.current = false;

    const ws = getUnifiedWebSocket();

    // Create the subscriber PeerConnection
    // We'll set it up when we receive the offer from SFU
    const pc = new RTCPeerConnection({
      iceServers: iceServers || [{ urls: 'stun:stun.cloudflare.com:3478' }],
    });
    sfuSubscribePcRef.current = pc;

    // ICE gathering logging
    pc.onicecandidate = event => {
      if (event.candidate) {
        console.log('📍 SFU Subscribe ICE candidate:', event.candidate.type);
      }
    };

    pc.oniceconnectionstatechange = () => {
      console.log('📡 SFU Subscribe ICE state:', pc.iceConnectionState);
    };

    pc.onconnectionstatechange = () => {
      console.log('🔗 SFU Subscribe connection state:', pc.connectionState);
    };

    // Handle incoming tracks from SFU (map mid -> publisher userId for video tiles)
    pc.ontrack = event => {
      const mid = event.transceiver?.mid;
      const mappedUserId = mid ? sfuMidToUserRef.current.get(mid) : undefined;
      const stream = event.streams[0];
      const fallbackKey = stream
        ? stream.id.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0)
        : Math.floor(Math.random() * 1_000_000);
      const ownerId = mappedUserId ?? fallbackKey;

      const existing = remoteStreamsRef.current.get(ownerId);
      const tracks = existing
        ? [...existing.getTracks().filter(t => t.id !== event.track.id)]
        : [];
      tracks.push(event.track);
      remoteStreamsRef.current.set(ownerId, new MediaStream(tracks));
      event.track.onended = () => refreshRemoteStreams();
      event.track.onmute = () => refreshRemoteStreams();
      event.track.onunmute = () => refreshRemoteStreams();
      refreshRemoteStreams();
    };

    // Request subscription - NO SDP offer needed
    // Server will return an SDP offer from the SFU
    ws.sendSfuSubscribe();
  }, [iceServers, refreshRemoteStreams]);

  // Handle SFU subscription offer (SFU generates the offer, we create an answer)
  const handleSfuSubscribeOffer = useCallback(
    async (event: HuddleSfuSubscribeOfferEvent) => {
      if (!sfuSubscribePcRef.current) {
        console.error('No SFU subscribe PeerConnection ready');
        sfuSubscribeNegotiatingRef.current = false;
        return;
      }

      try {
        // Record mid -> publisher userId before setRemoteDescription fires ontrack
        if (Array.isArray(event.tracks)) {
          event.tracks.forEach(t => {
            if (t.mid && typeof t.userId === 'number') {
              sfuMidToUserRef.current.set(t.mid, t.userId);
            }
          });
        }

        // Set the remote description with the SFU's offer
        await sfuSubscribePcRef.current.setRemoteDescription(event.sdp_offer);

        // Create an answer
        const answer = await sfuSubscribePcRef.current.createAnswer();
        await sfuSubscribePcRef.current.setLocalDescription(answer);

        console.log('📤 Sending SFU renegotiate answer');

        // Send the answer back to complete renegotiation
        const ws = getUnifiedWebSocket();
        ws.sendSfuRenegotiate(answer.sdp || '');

        console.log('✅ SFU subscription negotiation complete');
      } catch (err) {
        console.error('Failed to handle SFU subscribe offer:', err);
        sfuSubscribeNegotiatingRef.current = false;
      }
    },
    []
  );

  // Handle SFU renegotiation complete - unlock and process pending requests
  const handleSfuRenegotiateComplete = useCallback(
    (_event: HuddleSfuRenegotiateCompleteEvent) => {
      console.log('✅ SFU renegotiation confirmed by server');
      sfuSubscribeNegotiatingRef.current = false;

      // If there were pending subscription requests, process them now
      if (sfuSubscribePendingRef.current) {
        console.log('📥 Processing pending SFU subscription request');
        sfuSubscribePendingRef.current = false;
        // Small delay to let WebRTC settle
        setTimeout(() => {
          subscribeToSfu();
        }, 100);
      }
    },
    [subscribeToSfu]
  );

  const handleSfuPublishAnswer = useCallback(
    async (event: HuddleSfuPublishAnswerEvent) => {
      if (!sfuPublishPcRef.current) return;

      try {
        console.log(
          '📬 Received SFU publish answer, session:',
          event.session_id
        );
        await sfuPublishPcRef.current.setRemoteDescription(event.sdp_answer);
        console.log('✅ SFU publish connection established');

        // Store our session ID for reference
        if (event.session_id) {
          sfuSessionIdRef.current = event.session_id;
        }
      } catch (err) {
        console.error('Failed to set SFU publish answer:', err);
      }
    },
    []
  );

  const handleSfuUpgrade = useCallback(
    (event: HuddleSfuUpgradeEvent | HuddleSfuSessionEvent) => {
      console.log('📡 Received SFU upgrade event:', event);
      if (!isHuddleActive) {
        console.log('📡 Ignoring SFU upgrade - huddle not active');
        return;
      }
      if (huddleChatId !== event.room_id) {
        console.log('📡 Ignoring SFU upgrade - room mismatch', {
          huddleChatId,
          eventRoomId: event.room_id,
        });
        return;
      }

      console.log('📡 Initiating SFU upgrade');
      switchToSfu();
    },
    [isHuddleActive, huddleChatId, switchToSfu]
  );

  const handleSfuTrackAdded = useCallback(
    (event: HuddleSfuTrackAddedEvent) => {
      if (!isHuddleActive || !isUsingSfu) return;
      if (huddleChatId !== event.room_id) return;

      console.log(`🎵 New track from ${event.user_name}: ${event.track_name}`);
      // Re-subscribe to get the new track
      subscribeToSfu();
    },
    [isHuddleActive, isUsingSfu, huddleChatId, subscribeToSfu]
  );

  // Listen for SFU events
  useEffect(() => {
    const ws = getUnifiedWebSocket();
    const unsubUpgrade = ws.on('huddle.sfu_upgrade', handleSfuUpgrade);
    const unsubSession = ws.on('huddle.sfu_session', handleSfuUpgrade);
    const unsubPublish = ws.on(
      'huddle.sfu_publish_answer',
      handleSfuPublishAnswer
    );
    const unsubSubscribeOffer = ws.on(
      'huddle.sfu_subscribe_offer',
      handleSfuSubscribeOffer
    );
    const unsubRenegotiateComplete = ws.on(
      'huddle.sfu_renegotiate_complete',
      handleSfuRenegotiateComplete
    );
    const unsubTrack = ws.on('huddle.sfu_track_added', handleSfuTrackAdded);

    // Handle SFU errors - release negotiation lock
    const unsubError = ws.on('error', event => {
      if (
        event.code === 'SFU_SUBSCRIBE_FAILED' ||
        event.code === 'SFU_RENEGOTIATE_FAILED'
      ) {
        console.warn('SFU operation failed:', event.message);
        sfuSubscribeNegotiatingRef.current = false;
      }
    });

    return () => {
      unsubUpgrade();
      unsubSession();
      unsubPublish();
      unsubSubscribeOffer();
      unsubRenegotiateComplete();
      unsubTrack();
      unsubError();
    };
  }, [
    handleSfuUpgrade,
    handleSfuPublishAnswer,
    handleSfuSubscribeOffer,
    handleSfuRenegotiateComplete,
    handleSfuTrackAdded,
  ]);

  useEffect(() => {
    // Skip P2P connection management when using SFU
    if (isUsingSfu) return;
    if (!isHuddleActive || !localStreamRef.current || !user) return;

    huddleParticipants.forEach(participant => {
      if (participant.id === user.id) return;
      const initiator = user.id < participant.id;
      ensurePeerConnection(participant.id, initiator);
    });

    peersRef.current.forEach((pc, peerId) => {
      if (!huddleParticipants.some(participant => participant.id === peerId)) {
        pc.close();
        peersRef.current.delete(peerId);
        remoteStreamsRef.current.delete(peerId);
        refreshRemoteStreams();
      }
    });
  }, [
    ensurePeerConnection,
    huddleParticipants,
    isHuddleActive,
    isUsingSfu,
    refreshRemoteStreams,
    user,
  ]);

  useEffect(() => {
    if (!isHuddleActive || !user) return;
    const timeSinceJoin = Date.now() - huddleJoinTimeRef.current;
    if (timeSinceJoin < 5000) return;

    if (
      huddleParticipants &&
      huddleParticipants.length > 0 &&
      !huddleParticipants.some(participant => participant.id === user.id)
    ) {
      stopHuddle();
    }
  }, [huddleParticipants, isHuddleActive, stopHuddle, user]);

  return (
    <HuddleContext.Provider
      value={{
        isHuddleActive,
        huddleChatId,
        startHuddle,
        stopHuddle,
        remoteStreams,
        localVideoStream,
        isCameraOn,
        toggleCamera,
        videoQualityTier: videoProfile.tier,
        connectionDetails,
        isUsingSfu,
        sfuStats,
        isMuted,
        toggleMute,
        isDeafened,
        toggleDeafen,
        speakingUserIds,
        volumeLevels,
      }}
    >
      {children}
      <div
        className="fixed top-0 left-0 w-0 h-0 overflow-hidden pointer-events-none"
        aria-hidden="true"
      >
        <audio ref={localAudioRef} autoPlay muted playsInline />
        {remoteStreams.map(({ userId, stream }) => (
          <HiddenHuddleAudio
            key={userId}
            stream={stream}
            isDeafened={isDeafened}
          />
        ))}
      </div>
    </HuddleContext.Provider>
  );
}
