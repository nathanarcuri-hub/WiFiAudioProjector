import express from "express";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import {
  DEFAULT_SESSION,
  encodeAudioFrame,
  type AudioFrame,
  type HostHelloMessage,
  type HostStatusMessage,
  type StreamSession
} from "@wifi-audio-projector/protocol";
import type { HostMediaCommand, HostMediaStatus, HostPlaybackState, HostRuntimeStatus } from "../types.js";
import { getLanAddresses } from "./networkInfo.js";

export interface AudioStreamServerOptions {
  publicDir: string;
  port?: number;
  session?: StreamSession;
  mediaControlHandler?: MediaControlHandler;
  mediaStatusHandler?: (source?: string) => Promise<HostMediaStatus | undefined>;
  mediaControlEnabled?: () => boolean;
  onReceiverConnected?: ReceiverConnectedHandler;
  onReceiverCountChanged?: () => void;
}

type WebRtcOffer = {
  type: string;
  sdp: string;
};

type ReceiverConnectedHandler = (isConnected: () => boolean) => void;
type WebRtcAnswerHandler = (
  offer: WebRtcOffer, profileId?: string, onConnected?: ReceiverConnectedHandler
) => Promise<WebRtcOffer>;
type MediaControlHandler = (action: HostMediaCommand, source?: string) => HostPlaybackState | void | Promise<HostPlaybackState | void>;

function isMediaSource(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && /^[a-f0-9]{32}$/.test(value));
}

export class AudioStreamServer {
  private readonly app = express();
  private readonly server: HttpServer;
  private readonly wsServer: WebSocketServer;
  private readonly clients = new Set<WebSocket>();
  private readonly wavClients = new Set<ServerResponse>();
  private readonly notifiedListeners = new Set<string>();
  private session: StreamSession;
  private status: HostRuntimeStatus;
  private projectionEnabled = true;
  private webRtcAnswerHandler?: WebRtcAnswerHandler;
  private readonly controlToken = randomUUID();
  private readonly mediaControlHandler?: MediaControlHandler;
  private readonly mediaControlEnabled: () => boolean;
  private readonly onReceiverCountChanged?: () => void;

  constructor(options: AudioStreamServerOptions) {
    this.session = options.session ?? DEFAULT_SESSION;
    this.mediaControlHandler = options.mediaControlHandler;
    this.onReceiverCountChanged = options.onReceiverCountChanged;
    this.mediaControlEnabled = options.mediaControlEnabled ?? (() => Boolean(this.mediaControlHandler));
    const receiverConnected = (listenerId: unknown): ReceiverConnectedHandler | undefined => {
      if (!options.onReceiverConnected || typeof listenerId !== "string" || !/^[a-f0-9]{32}$/.test(listenerId)) return;
      return (isConnected) => {
        if (!this.projectionEnabled || this.notifiedListeners.has(listenerId)) return;
        this.notifiedListeners.add(listenerId);
        if (this.notifiedListeners.size > 512) {
          const oldest = this.notifiedListeners.values().next().value;
          if (oldest !== undefined) this.notifiedListeners.delete(oldest);
        }
        options.onReceiverConnected?.(isConnected);
      };
    };
    this.status = {
      streaming: false,
      connectedClients: 0,
      session: this.session,
      port: options.port ?? 0,
      addresses: []
    };

    this.app.use(express.json({ limit: "1mb" }));
    this.app.use(express.static(options.publicDir));

    this.app.get('/health', (_request, response) => {
      response.json({ ok: true });
    });

    this.app.get('/session', (_request, response) => {
      const mediaControls = this.mediaControlEnabled();
      response.setHeader('Cache-Control', 'no-store');
      response.json({
        ...this.session,
        capabilities: {
          mediaControls
        },
        controlToken: mediaControls ? this.controlToken : undefined
      });
    });

    const authorizeMedia: express.RequestHandler = (request, response, next) => {
      if (!this.mediaControlHandler || !this.mediaControlEnabled()) {
        response.status(503).json({ error: 'Host media controls are not available.' });
        return;
      }

      const token = request.get('x-wifi-audio-projector-token') ?? '';
      if (token !== this.controlToken) {
        response.status(403).json({ error: 'Host media control token was rejected.' });
        return;
      }
      next();
    };

    this.app.get('/media/status', authorizeMedia, async (request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      const source = request.query.source;
      if (!isMediaSource(source)) {
        response.status(400).json({ error: 'Unknown PC media source.' });
        return;
      }
      try {
        const status: Partial<HostMediaStatus> | undefined = options.mediaStatusHandler
          ? await options.mediaStatusHandler(source)
          : { playbackState: await this.mediaControlHandler?.("status", source) || undefined };
        if (status?.nowPlaying?.artworkId && request.query.artwork === status.nowPlaying.artworkId) {
          response.json({ ...status, nowPlaying: { ...status.nowPlaying, artwork: undefined } });
        } else {
          response.json(status ?? {});
        }
      } catch {
        response.json({ playbackState: "unknown" });
      }
    });

    this.app.post('/media/play-pause', authorizeMedia, async (request, response) => {
      const action = request.body?.action ?? "play-pause";
      if (action !== "play-pause" && action !== "play" && action !== "pause") {
        response.status(400).json({ error: 'Unknown host media action.' });
        return;
      }
      const source: unknown = request.body?.source;
      if (!isMediaSource(source)) {
        response.status(400).json({ error: 'Unknown PC media source.' });
        return;
      }
      try {
        const playbackState = await this.mediaControlHandler?.(action, source);
        response.json({ ok: true, playbackState });
      } catch (error) {
        response.status(500).json({
          error: error instanceof Error ? error.message : 'Host media control failed.'
        });
      }
    });

    this.app.get('/receiver', (_request, response) => {
      response.sendFile(path.join(options.publicDir, 'receiver-rtc.html'));
    });

    this.app.get('/receiver-low-latency', (_request, response) => {
      response.redirect(302, '/receiver');
    });

    this.app.get('/receiver-pcm', (_request, response) => {
      response.sendFile(path.join(options.publicDir, 'receiver.html'));
    });

    this.app.get('/listen.wav', (_request, response) => {
      if (!this.projectionEnabled) {
        response.status(503).json({ error: 'Projection is off.' });
        return;
      }
      response.status(200);
      response.setHeader('Content-Type', 'audio/wav');
      response.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      response.setHeader('Pragma', 'no-cache');
      response.setHeader('Expires', '0');
      response.setHeader('Connection', 'keep-alive');
      response.setHeader('Transfer-Encoding', 'chunked');
      response.flushHeaders();
      response.write(createWavHeader(this.session));

      this.wavClients.add(response);
      this.updateStatus();

      const cleanup = () => {
        this.wavClients.delete(response);
        this.updateStatus();
      };

      response.on('close', cleanup);
      response.on('finish', cleanup);
      response.on('error', cleanup);
    });

    this.app.post('/webrtc/offer', async (request, response) => {
      if (!this.projectionEnabled) {
        response.status(503).json({ error: 'Projection is off.' });
        return;
      }
      if (!this.webRtcAnswerHandler) {
        response.status(503).json({ error: 'Low-latency sender is not ready yet.' });
        return;
      }

      try {
        const body = request.body as Partial<WebRtcOffer>;
        if (typeof body?.type !== 'string' || typeof body?.sdp !== 'string') {
          response.status(400).json({ error: 'Invalid WebRTC offer.' });
          return;
        }

        const profileId = typeof request.query.profile === 'string' ? request.query.profile : undefined;
        const answer = await this.webRtcAnswerHandler(
          { type: body.type, sdp: body.sdp }, profileId, receiverConnected(request.query.listenerId)
        );
        response.json(answer);
      } catch (error) {
        response.status(500).json({ error: error instanceof Error ? error.message : 'WebRTC negotiation failed.' });
      }
    });

    this.server = createServer(this.app);
    this.wsServer = new WebSocketServer({
      server: this.server,
      path: '/stream'
    });

    this.wsServer.on('connection', (socket, request) => {
      if (!this.projectionEnabled) {
        socket.close(4001, 'Projection is off.');
        return;
      }
      this.clients.add(socket);
      this.updateStatus();
      this.sendHello(socket);
      this.sendStatus(socket);
      if (options.onReceiverConnected) {
        const query = new URLSearchParams(request.url?.split('?', 2)[1]);
        receiverConnected(query.get('listenerId'))?.(() => socket.readyState === socket.OPEN);
      }

      socket.on('close', () => {
        this.clients.delete(socket);
        this.updateStatus();
      });
    });
  }

  async listen(port = 0): Promise<number> {
    const desiredPort = port !== 0 && !await this.isPortAvailable(port)
      ? 0
      : port;

    await this.listenOnPort(desiredPort);

    const address = this.server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Unable to resolve listening port.');
    }

    this.status = {
      ...this.status,
      port: address.port,
      addresses: getLanAddresses()
    };

    return address.port;
  }

  getStatus(): HostRuntimeStatus {
    return this.status;
  }

  refreshAddresses(): string[] {
    const addresses = getLanAddresses();
    this.status = { ...this.status, addresses };
    return addresses;
  }

  updateSession(session: StreamSession): void {
    this.session = session;
    this.status = {
      ...this.status,
      session
    };
  }

  setStreaming(streaming: boolean): void {
    if (this.status.streaming === streaming) return;
    this.status = {
      ...this.status,
      streaming
    };
    this.broadcastStatus();
  }

  setWebRtcAnswerHandler(handler: WebRtcAnswerHandler): void {
    this.webRtcAnswerHandler = handler;
  }

  setProjectionEnabled(enabled: boolean): void {
    this.projectionEnabled = enabled;
    if (!enabled) {
      this.setStreaming(false);
      this.closeReceivers(true);
    }
  }

  broadcastFrame(frame: AudioFrame): void {
    if (this.clients.size === 0 && this.wavClients.size === 0) {
      return;
    }

    const payload = this.clients.size > 0 ? encodeAudioFrame(frame) : undefined;
    const maxQueuedBytes = frame.payload.length * Math.ceil(500 / this.session.frameDurationMs);

    for (const client of this.clients) {
      if (payload && client.readyState === client.OPEN && client.bufferedAmount <= maxQueuedBytes) {
        client.send(payload, { binary: true });
      }
    }

    for (const response of [...this.wavClients]) {
      if (response.writableEnded || response.destroyed) {
        this.wavClients.delete(response);
        continue;
      }

      try {
        if (response.writableLength > maxQueuedBytes) {
          response.destroy();
          continue;
        }
        response.write(frame.payload);
      } catch {
        this.wavClients.delete(response);
        response.destroy();
      }
    }
  }

  close(): void {
    this.closeReceivers();
    this.wsServer.close();
    this.server.close();
    this.server.closeAllConnections();
  }

  private closeReceivers(projectionTurnedOff = false): void {
    for (const response of this.wavClients) {
      response.end();
    }
    this.wavClients.clear();
    for (const client of this.clients) {
      if (projectionTurnedOff) client.close(4001, 'Projection is off.');
      else client.terminate();
    }
    this.clients.clear();
    this.updateStatus();
  }

  private sendHello(socket: WebSocket): void {
    const message: HostHelloMessage = {
      type: 'hello',
      ...this.session
    };

    socket.send(JSON.stringify(message));
  }

  private sendStatus(socket: WebSocket): void {
    const message: HostStatusMessage = {
      type: 'status',
      streaming: this.status.streaming,
      connectedClients: this.clientCount
    };

    socket.send(JSON.stringify(message));
  }

  private broadcastStatus(): void {
    const message: HostStatusMessage = {
      type: 'status',
      streaming: this.status.streaming,
      connectedClients: this.clientCount
    };

    const payload = JSON.stringify(message);
    for (const client of this.clients) {
      if (client.readyState === client.OPEN) {
        client.send(payload);
      }
    }
  }

  private updateStatus(): void {
    const countChanged = this.status.connectedClients !== this.clientCount;
    this.status = {
      ...this.status,
      connectedClients: this.clientCount
    };
    this.broadcastStatus();
    if (countChanged) this.onReceiverCountChanged?.();
  }

  private get clientCount(): number {
    return this.clients.size + this.wavClients.size;
  }

  private listenOnPort(port: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const handleListening = () => {
        cleanup();
        resolve();
      };

      const handleError = (error: Error) => {
        cleanup();
        reject(error);
      };

      const cleanup = () => {
        this.server.off("listening", handleListening);
        this.server.off("error", handleError);
      };

      this.server.once("listening", handleListening);
      this.server.once("error", handleError);
      this.server.listen(port);
    });
  }

  private isPortAvailable(port: number): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const probe = createNetServer();

      const cleanup = () => {
        probe.removeAllListeners("error");
        probe.removeAllListeners("listening");
      };

      probe.once("error", (error: NodeJS.ErrnoException) => {
        cleanup();
        if (error.code === "EADDRINUSE") {
          resolve(false);
          return;
        }

        reject(error);
      });

      probe.once("listening", () => {
        cleanup();
        probe.close((error) => {
          if (error) {
            reject(error);
            return;
          }

          resolve(true);
        });
      });

      probe.listen(port);
    });
  }
}

function createWavHeader(session: StreamSession): Buffer {
  const blockAlign = session.channels * (session.bitsPerSample / 8);
  const byteRate = session.sampleRate * blockAlign;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(0xffffffff, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(session.channels, 22);
  header.writeUInt32LE(session.sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(session.bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(0xffffffff, 40);

  return header;
}




