import { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Mic,
  MicOff,
  Video,
  VideoOff,
  Headphones,
  Phone,
  PhoneOff,
  Activity,
  ChevronDown,
  ChevronUp,
  Maximize2,
  MessageSquare,
} from 'lucide-react';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import WebRTCStats from '@/components/custom/WebRTCStats';
import { cn, getAvatarUrl } from '@/lib/utils';
import { Led, LevelMeter, Lcd, Kbd } from '@/components/console';

interface ChatHuddleStageProps {
  roomId?: number;
  isMobile?: boolean;
  participants: Array<{ id: number; name: string; avatar: string }>;
  isInHuddle: boolean;
  onJoinHuddle: () => void;
  onJoinVideoHuddle?: () => void;
  onLeaveHuddle: () => void;
  isMuted: boolean;
  onToggleMute: () => void;
  isDeafened: boolean;
  onToggleDeafen: () => void;
  isCameraOn?: boolean;
  onToggleCamera?: () => void;
  localVideoStream?: MediaStream | null;
  remoteStreams?: Array<{ userId: number; stream: MediaStream }>;
  videoQualityTier?: '720p' | '360p' | '270p';
  speakingUserIds: number[];
  volumeLevels: Record<number, number>;
  connectionDetails?: Record<number, any>;
  isUsingSfu?: boolean;
  sfuStats?: any;
  currentUserId: number;
}

function HuddleVideoElement({
  stream,
  mirrored = false,
}: {
  stream: MediaStream;
  mirrored?: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    el.srcObject = stream;
    el.play().catch(() => {});
  }, [stream]);

  return (
    <video
      ref={videoRef}
      autoPlay
      playsInline
      muted
      className={cn(
        'w-full h-full object-cover',
        mirrored && 'scale-x-[-1]'
      )}
    />
  );
}

export default function ChatHuddleStage({
  roomId,
  isMobile = false,
  participants,
  isInHuddle,
  onJoinHuddle,
  onJoinVideoHuddle,
  onLeaveHuddle,
  isMuted,
  onToggleMute,
  isDeafened,
  onToggleDeafen,
  isCameraOn = false,
  onToggleCamera,
  localVideoStream = null,
  remoteStreams = [],
  videoQualityTier = '720p',
  speakingUserIds,
  volumeLevels,
  connectionDetails,
  isUsingSfu,
  sfuStats,
  currentUserId,
}: ChatHuddleStageProps) {
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [isVideoMinimized, setIsVideoMinimized] = useState(false);
  const [showStatsModal, setShowStatsModal] = useState(false);

  const getVideoStreamForUser = (userId: number): MediaStream | null => {
    if (userId === currentUserId) {
      return isCameraOn ? localVideoStream : null;
    }
    const remote = remoteStreams.find(r => r.userId === userId);
    if (!remote) return null;
    const liveVideoTrack = remote.stream
      .getVideoTracks()
      .find(t => t.readyState === 'live' && !t.muted);
    return liveVideoTrack ? remote.stream : null;
  };

  const hasAnyVideo =
    (isCameraOn && Boolean(localVideoStream)) ||
    remoteStreams.some(r =>
      r.stream
        .getVideoTracks()
        .some(t => t.readyState === 'live' && !t.muted)
    );

  // Reset minimized state when video call ends so next video call opens full-screen on mobile
  useEffect(() => {
    if (!hasAnyVideo) {
      setIsVideoMinimized(false);
    }
  }, [hasAnyVideo]);

  const showMobileFullScreenVideo = isMobile && isInHuddle && hasAnyVideo && !isVideoMinimized;

  // If no one is in a huddle, don't show the stage
  if (!participants || participants.length === 0) {
    return null;
  }

  // Case 1: Room has active huddle, but current user hasn't joined
  if (!isInHuddle) {
    return (
      <div className="px-3 sm:px-4 py-2 bg-live/10 border-b border-live/30">
        <div className="flex items-center justify-between gap-2 sm:gap-3 max-w-4xl mx-auto">
          <div className="flex items-center gap-2.5 min-w-0">
            <Led tone="live" blink />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 font-mono text-xs font-bold text-foreground">
                <span>VOX BROADCAST ACTIVE</span>
                <span className="font-mono text-2xs px-1.5 py-0.2 rounded bg-live/20 text-live">
                  {participants.length} CONNECTED
                </span>
              </div>
              <p className="font-mono text-[10.5px] text-muted-foreground truncate">
                {participants.map(p => p.name).join(', ')}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-shrink-0">
            {/* Avatars */}
            <div className="hidden sm:flex items-center -space-x-1.5 mr-1">
              {participants.slice(0, 4).map(p => (
                <Avatar
                  key={p.id}
                  className="w-6 h-6 border ring-1 ring-card"
                >
                  <AvatarImage src={getAvatarUrl(p.avatar)} />
                  <AvatarFallback className="font-mono text-[8px] bg-well font-bold">
                    {p.name.charAt(0)}
                  </AvatarFallback>
                </Avatar>
              ))}
            </div>

            {onJoinVideoHuddle && (
              <button
                type="button"
                onClick={onJoinVideoHuddle}
                className="h-8 sm:h-7 px-2.5 rounded-full key text-primary font-mono text-xs font-bold flex items-center gap-1 active:translate-y-px"
                aria-label="Join with video"
              >
                <Video className="w-3.5 h-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Video</span>
              </button>
            )}

            <button
              type="button"
              onClick={onJoinHuddle}
              className="h-8 sm:h-7 px-3 rounded-full bg-live text-live-foreground font-mono text-xs font-bold flex items-center gap-1.5 shadow-key active:translate-y-px"
            >
              <Phone className="w-3 h-3 fill-current" aria-hidden="true" />
              <span>Join</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Case 2: Current user is connected to the huddle
  // Mobile full-viewport video call takeover (FaceTime-style PiP for 1-on-1, zero-overflow grid for groups)
  const selfParticipant = participants.find(p => p.id === currentUserId);
  const remoteParticipants = participants.filter(p => p.id !== currentUserId);
  const isOneOnOne = remoteParticipants.length === 1;

  const renderMobileVideoTile = (
    p: { id: number; name: string; avatar: string },
    className?: string
  ) => {
    const isSelf = p.id === currentUserId;
    const isSpeaking = speakingUserIds.includes(p.id);
    const userMuted = isSelf && isMuted;
    const volume = volumeLevels[p.id] || 0;
    const videoStream = getVideoStreamForUser(p.id);

    return (
      <div
        key={p.id}
        className={cn(
          'relative w-full h-full rounded-2xl overflow-hidden border bg-black/80 transition-all',
          isSpeaking ? 'border-live ring-2 ring-live/60' : 'border-white/10',
          className
        )}
      >
        {videoStream ? (
          <HuddleVideoElement stream={videoStream} mirrored={isSelf} />
        ) : (
          <div className="w-full h-full flex flex-col items-center justify-center bg-card/15 gap-2">
            <Avatar
              className={cn(
                'w-16 h-16 border-2',
                isSpeaking
                  ? 'border-live ring-2 ring-live/40 animate-pulse'
                  : 'border-white/20'
              )}
            >
              <AvatarImage src={getAvatarUrl(p.avatar)} />
              <AvatarFallback className="font-mono text-lg font-bold bg-well text-foreground">
                {p.name.charAt(0).toUpperCase()}
              </AvatarFallback>
            </Avatar>
          </div>
        )}

        <div className="absolute inset-x-0 bottom-0 px-3 py-2 bg-gradient-to-t from-black/80 via-black/40 to-transparent flex items-center justify-between gap-2">
          <span className="font-mono text-xs font-bold text-white truncate">
            {p.name} {isSelf && '(You)'}
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            {userMuted ? (
              <span className="bg-destructive text-destructive-foreground p-1 rounded-full">
                <MicOff className="w-3 h-3" aria-hidden="true" />
              </span>
            ) : (
              <LevelMeter
                active={isSpeaking}
                level={isSpeaking ? Math.min(1, volume * 2) : 0}
                bars={4}
              />
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <>
      {showMobileFullScreenVideo ? (
        <div className="fixed inset-0 z-50 flex flex-col bg-lcd text-white h-[100dvh] w-screen overflow-hidden">
          {/* Top Overlay Bar */}
          <div className="shrink-0 flex items-center justify-between gap-2 px-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2 bg-gradient-to-b from-black/70 to-transparent">
            <div className="flex items-center gap-2 min-w-0">
              <Led tone="live" blink />
              <span className="font-mono text-xs font-bold text-live shrink-0">
                LIVE
              </span>
              <span className="font-mono text-[11px] text-white/75 truncate">
                {isUsingSfu ? 'SFU' : 'P2P'} · {participants.length} · {videoQualityTier}
              </span>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setShowStatsModal(true)}
                aria-label="Voice & video diagnostics"
                className="size-10 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-live backdrop-blur-sm"
              >
                <Activity className="w-4 h-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => setIsVideoMinimized(true)}
                aria-label="Minimize to chat"
                className="h-10 px-3 rounded-full bg-white/10 hover:bg-white/20 flex items-center gap-1.5 font-mono text-xs font-semibold text-white backdrop-blur-sm"
              >
                <MessageSquare className="w-4 h-4" aria-hidden="true" />
                <span>Chat</span>
              </button>
            </div>
          </div>

          {/* Full-Viewport Video Canvas (Zero Overflow) */}
          <div className="flex-1 min-h-0 relative px-2.5 py-1 overflow-hidden">
            {isOneOnOne ? (
              <div className="relative w-full h-full">
                {renderMobileVideoTile(remoteParticipants[0])}
                {selfParticipant && (
                  <div className="absolute right-3 bottom-3 w-28 aspect-[3/4] z-10 shadow-lift rounded-xl overflow-hidden">
                    {renderMobileVideoTile(
                      selfParticipant,
                      'rounded-xl border-white/25'
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div
                className={cn(
                  'grid h-full w-full gap-2 auto-rows-fr',
                  participants.length <= 2 ? 'grid-cols-1' : 'grid-cols-2'
                )}
              >
                {participants.map(p => renderMobileVideoTile(p))}
              </div>
            )}
          </div>

          {/* Bottom Floating Controls Dock */}
          <div className="shrink-0 flex items-center justify-center px-4 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
            <div className="flex items-center gap-3 px-4 py-2.5 rounded-2xl bg-black/70 backdrop-blur-md border border-white/15 shadow-lift">
              <button
                type="button"
                onClick={onToggleMute}
                aria-label={isMuted ? 'Unmute microphone' : 'Mute microphone'}
                aria-pressed={isMuted}
                className={cn(
                  'size-12 rounded-full flex items-center justify-center transition-all active:scale-95',
                  isMuted
                    ? 'bg-destructive text-destructive-foreground'
                    : 'bg-white/15 text-white hover:bg-white/25'
                )}
              >
                {isMuted ? (
                  <MicOff className="w-5 h-5" aria-hidden="true" />
                ) : (
                  <Mic className="w-5 h-5" aria-hidden="true" />
                )}
              </button>

              {onToggleCamera && (
                <button
                  type="button"
                  onClick={onToggleCamera}
                  aria-label={isCameraOn ? 'Turn camera off' : 'Turn camera on'}
                  aria-pressed={isCameraOn}
                  className={cn(
                    'size-12 rounded-full flex items-center justify-center transition-all active:scale-95',
                    isCameraOn
                      ? 'bg-live text-live-foreground'
                      : 'bg-white/15 text-white hover:bg-white/25'
                  )}
                >
                  {isCameraOn ? (
                    <Video className="w-5 h-5" aria-hidden="true" />
                  ) : (
                    <VideoOff className="w-5 h-5" aria-hidden="true" />
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={onToggleDeafen}
                aria-label={isDeafened ? 'Undeafen audio' : 'Deafen audio'}
                aria-pressed={isDeafened}
                className={cn(
                  'size-12 rounded-full flex items-center justify-center transition-all active:scale-95',
                  isDeafened
                    ? 'bg-destructive text-destructive-foreground'
                    : 'bg-white/15 text-white hover:bg-white/25'
                )}
              >
                <Headphones className="w-5 h-5" aria-hidden="true" />
              </button>

              <button
                type="button"
                onClick={onLeaveHuddle}
                aria-label="Leave call"
                className="size-12 rounded-full bg-destructive text-destructive-foreground flex items-center justify-center transition-all active:scale-95"
              >
                <PhoneOff className="w-5 h-5" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      ) : isMobile && hasAnyVideo && isVideoMinimized ? (
        <div className="w-full max-w-full overflow-hidden border-b border-live/30 bg-live/10 shrink-0 px-3 py-2">
          <div className="flex items-center justify-between gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setIsVideoMinimized(false)}
              className="flex items-center gap-2 min-w-0 flex-1 text-left"
              aria-label="Return to full-screen video"
            >
              <Led tone="live" blink />
              <span className="font-mono text-xs font-bold text-live truncate">
                Video call · {participants.length}
              </span>
            </button>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={onToggleMute}
                aria-label={isMuted ? 'Unmute microphone' : 'Mute microphone'}
                className={cn(
                  'size-8 rounded-md flex items-center justify-center transition-all',
                  isMuted
                    ? 'bg-destructive text-destructive-foreground shadow-key'
                    : 'key text-live'
                )}
              >
                {isMuted ? (
                  <MicOff className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <Mic className="w-3.5 h-3.5" aria-hidden="true" />
                )}
              </button>

              <button
                type="button"
                onClick={() => setIsVideoMinimized(false)}
                className="h-8 px-2.5 rounded-md bg-live text-live-foreground font-mono text-xs font-bold flex items-center gap-1 shadow-key active:translate-y-px"
                aria-label="Expand video"
              >
                <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Video</span>
              </button>

              <button
                type="button"
                onClick={onLeaveHuddle}
                aria-label="Leave call"
                className="size-8 rounded-md bg-destructive text-destructive-foreground flex items-center justify-center shadow-key active:translate-y-px"
              >
                <PhoneOff className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      ) : (
      <div className="w-full max-w-full overflow-hidden border-b border-border bg-well shadow-well transition-all shrink-0">
        <div className="px-3 sm:px-4 py-2 max-w-5xl mx-auto">
          {/* Header Control Row */}
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <Led tone="live" blink />
              <div className="min-w-0 font-mono text-xs font-bold text-foreground flex items-center gap-1.5 truncate">
                <span className="text-live shrink-0">LIVE</span>
                <span className="text-muted-foreground font-normal shrink-0">/</span>
                <span className="text-muted-foreground font-medium text-[11px] truncate">
                  {isUsingSfu ? 'SFU' : 'P2P'} · {participants.length}
                  {hasAnyVideo ? ` · ${videoQualityTier}` : ''}
                </span>
              </div>
            </div>

            {/* Quick Actions Bar */}
            <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
              {/* Telemetry Stats */}
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      onClick={() => setShowStatsModal(true)}
                      className="size-7 rounded-md key flex items-center justify-center text-live"
                    >
                      <Activity className="w-3.5 h-3.5" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <span className="font-mono text-xs">WEBRTC TELEMETRY</span>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>

              {/* Mute button */}
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      onClick={onToggleMute}
                      className={cn(
                        'h-7 px-2.5 rounded-md font-mono text-[11px] font-bold flex items-center gap-1 transition-all',
                        isMuted
                          ? 'bg-destructive text-destructive-foreground shadow-key'
                          : 'key text-live'
                      )}
                    >
                      {isMuted ? (
                        <>
                          <MicOff className="w-3 h-3" />
                          <span className="hidden xs:inline">MUTED</span>
                        </>
                      ) : (
                        <>
                          <Mic className="w-3 h-3" />
                          <span className="hidden xs:inline">MUTE</span>
                        </>
                      )}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <span className="font-mono text-xs">{isMuted ? 'UNMUTE [TX]' : 'MUTE [TX]'}</span>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>

              {/* Camera toggle button */}
              {onToggleCamera && (
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        onClick={onToggleCamera}
                        aria-label={
                          isCameraOn ? 'Turn camera off' : 'Turn camera on'
                        }
                        aria-pressed={isCameraOn}
                        className={cn(
                          'h-8 sm:h-7 px-2.5 rounded-md font-mono text-[11px] font-bold flex items-center gap-1 transition-all',
                          isCameraOn
                            ? 'bg-live text-live-foreground shadow-key'
                            : 'key text-foreground'
                        )}
                      >
                        {isCameraOn ? (
                          <>
                            <Video className="w-3.5 h-3.5 sm:w-3 sm:h-3" aria-hidden="true" />
                            <span className="hidden sm:inline">CAM</span>
                          </>
                        ) : (
                          <>
                            <VideoOff className="w-3.5 h-3.5 sm:w-3 sm:h-3" aria-hidden="true" />
                            <span className="hidden sm:inline">CAM</span>
                          </>
                        )}
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>
                      <span className="font-mono text-xs">
                        {isCameraOn
                          ? `Turn camera off (${videoQualityTier})`
                          : `Turn camera on (${videoQualityTier} auto)`}
                      </span>
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              )}

              {/* Deafen button */}
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      onClick={onToggleDeafen}
                      className={cn(
                        'size-7 rounded-md flex items-center justify-center transition-all',
                        isDeafened
                          ? 'bg-destructive text-destructive-foreground shadow-key'
                          : 'key text-foreground'
                      )}
                    >
                      <Headphones className="w-3.5 h-3.5" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <span className="font-mono text-xs">
                      {isDeafened ? 'UNDEAFEN AUDIO' : 'DEAFEN AUDIO'}
                    </span>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>

              {/* Disconnect button */}
              <button
                onClick={onLeaveHuddle}
                className="h-7 px-2.5 rounded-md bg-destructive text-destructive-foreground font-mono text-[11px] font-bold flex items-center gap-1 shadow-key active:translate-y-px"
              >
                <PhoneOff className="w-3 h-3" />
                <span className="hidden xs:inline">LEAVE</span>
              </button>

              {/* Collapse toggle */}
              <button
                onClick={() => setIsCollapsed(!isCollapsed)}
                className="size-7 rounded-md key flex items-center justify-center text-muted-foreground hover:text-foreground"
                aria-label={isCollapsed ? 'Expand console' : 'Collapse console'}
              >
                {isCollapsed ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronUp className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
          </div>

          {/* Participant Mixer Strips / Desktop Video Grid (Collapsible) */}
          <AnimatePresence>
            {!isCollapsed && !(isMobile && hasAnyVideo && isVideoMinimized) && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.15 }}
                className={cn(
                  'pt-2',
                  hasAnyVideo
                    ? 'max-h-[45vh] overflow-y-auto custom-scrollbar'
                    : 'overflow-hidden'
                )}
              >
                <div
                  className={cn(
                    'grid gap-2',
                    hasAnyVideo
                      ? participants.length <= 2
                        ? 'grid-cols-1 sm:grid-cols-2'
                        : 'grid-cols-2 sm:grid-cols-3'
                      : 'grid-cols-2 xs:grid-cols-3 sm:grid-cols-4 md:grid-cols-6'
                  )}
                >
                  {participants.map(p => {
                    const isSelf = p.id === currentUserId;
                    const isSpeaking = speakingUserIds.includes(p.id);
                    const userMuted = isSelf && isMuted;
                    const volume = volumeLevels[p.id] || 0;
                    const videoStream = getVideoStreamForUser(p.id);

                    if (hasAnyVideo) {
                      return (
                        <div
                          key={p.id}
                          className={cn(
                            'relative aspect-video rounded-xl overflow-hidden border transition-all bg-lcd',
                            isSpeaking
                              ? 'border-live ring-2 ring-live/50'
                              : 'border-border'
                          )}
                        >
                          {videoStream ? (
                            <HuddleVideoElement
                              stream={videoStream}
                              mirrored={isSelf}
                            />
                          ) : (
                            <div className="w-full h-full flex flex-col items-center justify-center bg-card/90 gap-1.5">
                              <Avatar
                                className={cn(
                                  'w-12 h-12 border ring-1',
                                  isSpeaking
                                    ? 'ring-live border-live animate-pulse'
                                    : 'ring-border border-border'
                                )}
                              >
                                <AvatarImage src={getAvatarUrl(p.avatar)} />
                                <AvatarFallback className="font-mono text-sm font-bold bg-well">
                                  {p.name.charAt(0).toUpperCase()}
                                </AvatarFallback>
                              </Avatar>
                            </div>
                          )}

                          {/* Bottom overlay bar */}
                          <div className="absolute inset-x-0 bottom-0 px-2.5 py-1.5 bg-gradient-to-t from-black/75 via-black/40 to-transparent flex items-center justify-between gap-2">
                            <span className="font-mono text-[11px] font-bold text-white truncate">
                              {p.name} {isSelf && '(You)'}
                            </span>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {userMuted ? (
                                <span className="bg-destructive text-destructive-foreground p-1 rounded-full">
                                  <MicOff className="w-2.5 h-2.5" aria-hidden="true" />
                                </span>
                              ) : (
                                <LevelMeter
                                  active={isSpeaking}
                                  level={isSpeaking ? Math.min(1, volume * 2) : 0}
                                  bars={4}
                                />
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    }

                    return (
                      <div
                        key={p.id}
                        className={cn(
                          'relative flex flex-col items-center justify-center p-2 rounded-lg border transition-all',
                          'bg-card text-card-foreground shadow-panel',
                          isSpeaking
                            ? 'border-live/60 ring-1 ring-live/40'
                            : 'border-border'
                        )}
                      >
                        {/* Avatar */}
                        <div className="relative mb-1">
                          <Avatar
                            className={cn(
                              'w-8 h-8 border ring-1 transition-all',
                              isSpeaking
                                ? 'ring-live border-live animate-pulse'
                                : 'ring-card border-card'
                            )}
                          >
                            <AvatarImage src={getAvatarUrl(p.avatar)} />
                            <AvatarFallback className="font-mono text-[9px] font-bold bg-well">
                              {p.name.charAt(0).toUpperCase()}
                            </AvatarFallback>
                          </Avatar>

                          {userMuted && (
                            <span className="absolute -bottom-1 -right-1 bg-destructive text-destructive-foreground p-0.5 rounded-full shadow-xs">
                              <MicOff className="w-2.5 h-2.5" />
                            </span>
                          )}
                        </div>

                        {/* Name */}
                        <span className="font-mono text-[10.5px] font-bold truncate max-w-full text-foreground">
                          {p.name} {isSelf && '(YOU)'}
                        </span>

                        {/* Status + Level Meter */}
                        <div className="flex items-center gap-1.5 mt-1">
                          <LevelMeter
                            active={isSpeaking}
                            level={isSpeaking ? Math.min(1, volume * 2) : 0}
                            bars={4}
                          />
                          <span
                            className={cn(
                              'font-mono text-[9px]',
                              userMuted
                                ? 'text-destructive font-bold'
                                : isSpeaking
                                  ? 'text-live font-bold'
                                  : 'text-muted-foreground'
                            )}
                          >
                            {userMuted
                              ? 'MUTED'
                              : isSpeaking
                                ? 'VOX'
                                : 'STANDBY'}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>
      )}

      {/* Diagnostics Dialog */}
      <Dialog open={showStatsModal} onOpenChange={setShowStatsModal}>
        <DialogContent className="w-[calc(100vw-1.5rem)] sm:max-w-2xl max-h-[85dvh] p-0 gap-0 overflow-hidden flex flex-col bg-card border border-border shadow-lift rounded-2xl sm:rounded-xl">
          {/* Top Instrument Bezel / Header */}
          <div className="relative shrink-0 px-3.5 sm:px-5 py-3.5 sm:py-4 border-b border-border bg-card select-none">
            {/* Corner chassis screws */}
            <span className="screw hidden sm:inline-block absolute top-3 left-3 opacity-60" aria-hidden="true" />
            <span className="screw hidden sm:inline-block absolute top-3 right-12 opacity-60" aria-hidden="true" />

            <div className="flex items-start justify-between gap-2 sm:gap-3 sm:pl-3 pr-10">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                  <DialogTitle className="label-engraved text-xs font-bold text-foreground">
                    VOICE DIAGNOSTICS
                  </DialogTitle>
                  <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-well text-muted-foreground border border-border">
                    OPUS·48K
                  </span>
                </div>
                <DialogDescription className="font-mono text-xs text-muted-foreground truncate">
                  Room #{roomId ?? ''} · Live packet &amp; latency metrics
                </DialogDescription>
              </div>

              <div className="hidden sm:flex items-center gap-2 shrink-0">
                <Lcd className="px-2 py-0.5 flex items-center gap-1.5 shrink-0">
                  <Led tone="live" blink />
                  <span className="font-mono text-[10px] font-bold text-live">ON AIR</span>
                </Lcd>
              </div>
            </div>

            {/* Transceiver & RF status strip */}
            <div className="mt-3 mx-1 p-2 rounded-lg bg-well border border-border/80 flex flex-wrap items-center justify-between gap-2 text-2xs font-mono">
              <div className="flex items-center gap-3">
                {/* Local Mic Status */}
                <div className="flex items-center gap-1.5">
                  <Led tone={isMuted ? 'danger' : 'live'} />
                  <span className={cn(isMuted ? 'text-destructive font-bold' : 'text-live font-semibold')}>
                    {isMuted ? 'TX: MUTED' : 'TX: LIVE'}
                  </span>
                </div>

                {/* Local Audio Status */}
                <div className="flex items-center gap-1.5 text-muted-foreground">
                  <Headphones className="size-3" />
                  <span>{isDeafened ? 'RX: DEAF' : 'RX: ACTIVE'}</span>
                </div>

                {/* Topology */}
                <span className="hidden sm:inline text-muted-foreground/40">|</span>
                <span className="hidden sm:inline text-muted-foreground">
                  TOPOLOGY: {isUsingSfu ? 'SFU RELAY (EDGE)' : 'P2P FULL-MESH'}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-card text-muted-foreground border border-border/60">
                  OPUS·48kHz·SRTP
                </span>
                <button
                  type="button"
                  onClick={onToggleMute}
                  className={cn(
                    'h-5 px-2 rounded font-mono text-[10px] font-bold transition-all active:translate-y-px',
                    isMuted
                      ? 'bg-destructive text-destructive-foreground shadow-xs'
                      : 'key text-foreground'
                  )}
                >
                  {isMuted ? 'UNMUTE' : 'MUTE'}
                </button>
              </div>
            </div>
          </div>

          {/* Telemetry body */}
          <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden p-3.5 sm:p-5 bg-card">
            <WebRTCStats
              connectionDetails={connectionDetails || {}}
              connectedPeers={participants as any}
              isUsingSfu={isUsingSfu}
              sfuStats={sfuStats}
              scrollable={false}
            />
          </div>

          {/* Instrument Footer */}
          <div className="relative shrink-0 border-t border-border bg-card p-3 sm:px-5 sm:py-3 flex flex-wrap items-center justify-between gap-2.5">
            {/* Calibration tick marks */}
            <div className="absolute -top-1.5 left-0 right-0 h-1.5 ticks opacity-30 pointer-events-none" />

            {/* Shortcut hint (desktop only) */}
            <div className="hidden sm:flex items-center gap-1.5 text-2xs font-mono text-muted-foreground">
              <span>SHORTCUT:</span>
              <Kbd>Ctrl</Kbd>
              <span>+</span>
              <Kbd>Shift</Kbd>
              <span>+</span>
              <Kbd>M</Kbd>
              <span className="text-muted-foreground/70">MUTE</span>
            </div>

            {/* Action buttons */}
            <div className="flex items-center gap-2 w-full sm:w-auto">
              <button
                type="button"
                onClick={onLeaveHuddle}
                className="flex-1 sm:flex-none h-10 sm:h-8 px-3 rounded-lg bg-destructive text-destructive-foreground font-mono text-xs sm:text-2xs font-bold flex items-center justify-center gap-1.5 shadow-key active:translate-y-px"
              >
                <PhoneOff className="size-3.5 sm:size-3" aria-hidden="true" />
                <span>Leave</span>
              </button>
              <button
                type="button"
                onClick={() => setShowStatsModal(false)}
                className="flex-1 sm:flex-none h-10 sm:h-8 px-3.5 rounded-lg key font-mono text-xs sm:text-2xs font-bold text-foreground hover:bg-muted active:translate-y-px"
              >
                Close
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
