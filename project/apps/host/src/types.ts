import type { StreamSession } from "@wifi-audio-projector/protocol";

export type HostMediaAction = "play-pause" | "play" | "pause";
export type HostMediaCommand = HostMediaAction | "status";
export type HostPlaybackState = "playing" | "paused" | "unknown";
export interface HostNowPlaying {
  title: string;
  source: string;
  position?: number;
  duration?: number;
  rate?: number;
  artworkId?: string;
  artwork?: string;
}

export interface HostMediaStatus {
  playbackState: HostPlaybackState;
  nowPlaying?: HostNowPlaying | null;
  selectedSource?: string | null;
  sources?: Array<{ id: string; source: string; title?: string }>;
}

export interface HostRuntimeStatus {
  streaming: boolean;
  connectedClients: number;
  session: StreamSession;
  port: number;
  addresses: string[];
}
