import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { DEFAULT_SESSION } from "@wifi-audio-projector/protocol";
import { CaptureBridge, type CaptureSelectionCommand } from "./capture/captureBridge.js";
import { controlHostMedia, pausePlayingHostMedia, readHostMediaStatus, stopHostMediaControls, warmHostMediaControls } from "./media/hostMediaControls.js";
import { AudioStreamServer } from "./server/audioStreamServer.js";
import { MdnsAdvertiser } from "./server/mdnsAdvertiser.js";
import type { NodeAudioSender } from "./webrtc/nodeAudioSender.js";

const project = fileURLToPath(new URL("../../..", import.meta.url));
const hostDir = fileURLToPath(new URL("..", import.meta.url));
const settingsDir = path.join(process.env.LOCALAPPDATA || homedir(), "WiFiAudioProjector");
const settingsFile = path.join(settingsDir, "settings.json");
const controlOrigin = "http://127.0.0.1:39395";
const token = randomUUID();
const portableHelper = process.env.WIFI_AUDIO_PORTABLE_EXE;

type Settings = {
  selection: CaptureSelectionCommand;
  address: string;
  mediaControls: boolean;
  staticReceiver?: StaticReceiver;
};

type StaticReceiver = { enabled: boolean; hostname: string; port: number };

function isStaticReceiver(value: unknown): value is StaticReceiver {
  if (!value || typeof value !== "object") return false;
  return "enabled" in value && typeof value.enabled === "boolean"
    && "hostname" in value && typeof value.hostname === "string" && /^wifi-audio-[0-9a-f]{12}\.local$/.test(value.hostname)
    && "port" in value && typeof value.port === "number" && Number.isInteger(value.port)
    && value.port > 0 && value.port <= 65535;
}

function isSelection(value: unknown): value is CaptureSelectionCommand {
  if (!value || typeof value !== "object" || !("mode" in value)) return false;
  return value.mode === "follow-default" || value.mode === "all-active"
    || (value.mode === "specific-device" && "deviceId" in value
      && typeof value.deviceId === "string" && value.deviceId.length > 0);
}

async function loadSettings(): Promise<Settings> {
  const defaults: Settings = { selection: { mode: "follow-default" }, address: "", mediaControls: false };
  try {
    const saved = JSON.parse(await readFile(settingsFile, "utf8")) as Partial<Settings> | null;
    return {
      selection: isSelection(saved?.selection) ? saved.selection : defaults.selection,
      address: typeof saved?.address === "string" ? saved.address : "",
      mediaControls: saved?.mediaControls === true,
      staticReceiver: isStaticReceiver(saved?.staticReceiver) ? saved.staticReceiver : undefined
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Could not read settings", error);
    return defaults;
  }
}

async function run(): Promise<void> {
  let settings = await loadSettings();
  let save = Promise.resolve();
  let capture: CaptureBridge | undefined;
  let sender: NodeAudioSender | undefined;
  let loadSender: Promise<NodeAudioSender> | undefined;
  let advertiser: MdnsAdvertiser | undefined;
  let advertisedNetwork = "";
  let discoveryError = "";
  let discoveryTimer: NodeJS.Timeout | undefined;
  let captureError = "";
  let webRtcError = "";
  let restarting = false;
  let restartAvailable = true;
  let savedSelectionApplied = false;
  let stopping = false;
  let poweredOn = true;
  let projectionVersion = 0;
  let lastChime = -Infinity;
  let networkReady = false;
  let hadReceivers = false;
  let pauseTimer: NodeJS.Timeout | undefined;
  const session = { ...DEFAULT_SESSION, hostName: "WiFi Audio Projector", sessionId: randomUUID() };
  const server = new AudioStreamServer({
    publicDir: path.join(hostDir, "public"),
    session,
    mediaControlHandler: controlHostMedia,
    mediaStatusHandler: readHostMediaStatus,
    mediaControlEnabled: () => poweredOn && settings.mediaControls,
    onReceiverCountChanged: receiverCountChanged,
    onReceiverConnected: (isConnected) => {
      const version = projectionVersion;
      // Give the receiver time to attach its audio output before the chime enters the stream.
      setTimeout(() => {
        const now = performance.now();
        if (!poweredOn || stopping || version !== projectionVersion || !capture || !isConnected() || now - lastChime < 750) return;
        lastChime = now;
        try {
          capture.playConnectionChime();
        } catch (error) {
          console.error("Could not send the connection chime to the capture helper", error);
        }
      }, 220).unref();
    }
  });

  function syncMediaControls(): void {
    if (poweredOn && settings.mediaControls) warmHostMediaControls();
    else stopHostMediaControls();
  }

  function connectedReceiverCount(): number {
    return server.getStatus().connectedClients + (sender?.connectedReceivers ?? 0);
  }

  function receiverCountChanged(): void {
    const hasReceivers = poweredOn && !stopping && connectedReceiverCount() > 0;
    if (hasReceivers || !poweredOn || stopping) {
      clearTimeout(pauseTimer);
      pauseTimer = undefined;
    } else if (hadReceivers) {
      const timer = setTimeout(() => {
        void pausePlayingHostMedia(() => pauseTimer === timer && poweredOn && !stopping && connectedReceiverCount() === 0)
          .catch((error: unknown) => console.error("Could not pause the PC after the last receiver disconnected", error))
          .finally(() => {
            if (pauseTimer === timer) pauseTimer = undefined;
            if (!settings.mediaControls) stopHostMediaControls();
          });
      }, 4_000).unref();
      pauseTimer = timer;
    }
    hadReceivers = hasReceivers;
  }

  function persist(): Promise<void> {
    const contents = JSON.stringify(settings, null, 2);
    const write = save.then(async () => {
      await mkdir(settingsDir, { recursive: true });
      await writeFile(`${settingsFile}.tmp`, contents, "utf8");
      await rename(`${settingsFile}.tmp`, settingsFile);
    });
    save = write.catch((error: unknown) => console.error("Could not save settings", error));
    return write;
  }

  function refreshDiscovery(addresses: string[]): void {
    if (!networkReady || stopping) return;
    const port = server.getStatus().port;
    const fixed = settings.staticReceiver;
    const hostname = fixed?.enabled && fixed.port === port ? fixed.hostname : undefined;
    const signature = hostname ? `${hostname}:${port}:${addresses.join(",")}` : `dynamic:${port}`;
    if (signature === advertisedNetwork) return;

    advertisedNetwork = signature;
    discoveryError = "";
    advertiser?.stop();
    advertiser = undefined;
    if (hostname && addresses.length === 0) return;

    const onError = (error: unknown) => {
      if (advertisedNetwork !== signature) return;
      if (hostname) discoveryError = "The local name could not be announced. Turn off Static receiver to use the LAN address.";
      console.error("Local discovery is unavailable", error);
    };
    try {
      advertiser = new MdnsAdvertiser(onError);
      advertiser.start(port, session, hostname);
    } catch (error) {
      onError(error);
    }
  }

  function disableWebRtc(error: unknown): void {
    sender?.close();
    sender = undefined;
    webRtcError = "Low-latency audio is unavailable. Use compatibility mode or VLC.";
    console.error(webRtcError, error);
  }

  async function startCapture(): Promise<void> {
    if (!poweredOn || restarting || stopping) return;
    restarting = true;
    captureError = "";
    savedSelectionApplied = false;
    const previousCapture = capture;
    capture = undefined;
    previousCapture?.stop();
    sender?.close();
    server.setStreaming(false);
    const bridge = new CaptureBridge(project, portableHelper ? { executable: portableHelper } : {
      executable: process.env.WIFI_AUDIO_DOTNET || "dotnet.exe",
      dll: path.join(project, "native", "windows-capture-helper", "bin", "mode-compare",
        "net8.0-windows", "WindowsCaptureHelper.dll")
    });
    capture = bridge;
    bridge.onStateChanged((state) => {
      if (stopping || capture !== bridge) return;
      if (!state.devices.some((device) => device.isCapturing)) server.setStreaming(false);
      if (!state.helperConnected && !restarting) {
        captureError = "Capture disconnected.";
        if (restartAvailable) {
          restartAvailable = false;
          queueMicrotask(() => void startCapture());
        }
        return;
      }
      if (!savedSelectionApplied && state.helperConnected && state.devices.length > 0) {
        const selection = settings.selection;
        if (selection.mode === "specific-device" && !state.devices.some((device) => device.id === selection.deviceId && device.isActive)) {
          savedSelectionApplied = true;
          // Keep the saved selection so the dashboard can offer to switch back.
          return;
        }
        savedSelectionApplied = true;
        bridge.updateSelection(selection);
      }
    });
    try {
      const format = await bridge.start((frame) => {
        if (stopping || capture !== bridge || restarting) return;
        try {
          sender?.pushFrame(frame.payload);
        } catch (error) {
          disableWebRtc(error);
        }
        server.setStreaming(true);
        server.broadcastFrame(frame);
      });
      if (stopping || capture !== bridge) return;
      server.updateSession({ ...session, ...format });
      if (!bridge.getState().helperConnected) throw new Error("The capture helper disconnected during startup.");
    } catch (error) {
      if (stopping || capture !== bridge) return;
      captureError = error instanceof Error ? error.message : String(error);
      console.error(captureError);
      bridge.stop();
    } finally {
      if (capture === bridge) restarting = false;
    }
  }

  const control = express();
  control.disable("x-powered-by");
  control.use((request, response, next) => {
    response.setHeader("Cache-Control", "no-store");
    if (request.get("host") !== new URL(controlOrigin).host) {
      response.sendStatus(403);
      return;
    }
    if (request.method === "POST" && (request.get("origin") !== controlOrigin || request.get("x-wap-control") !== token)) {
      response.sendStatus(403);
      return;
    }
    next();
  });
  control.use(express.json({ limit: "8kb" }));
  control.get("/health", (_request, response) => response.json({ app: "wifi-audio-projector-lightweight" }));
  let qr: { url: string; data: string } | undefined;
  control.get("/status", async (_request, response) => {
    const addresses = networkReady ? server.refreshAddresses() : [];
    refreshDiscovery(addresses);
    const address = addresses.includes(settings.address) ? settings.address : addresses[0];
    const port = server.getStatus().port;
    const fixed = settings.staticReceiver?.enabled ? settings.staticReceiver : undefined;
    const portConflict = Boolean(fixed && networkReady && port !== fixed.port);
    const base = fixed
      ? networkReady && !portConflict ? `http://${fixed.hostname}:${fixed.port}` : ""
      : address ? `http://${address}:${port}` : "";
    const receiverLinkError = portConflict
      ? `Port ${fixed?.port} is in use. Restart when it is free or turn off Static receiver.`
      : fixed && addresses.length === 0 ? "Waiting for a LAN address."
      : discoveryError;
    const receiverUrl = base ? `${base}/receiver` : "";
    if (receiverUrl && qr?.url !== receiverUrl) {
      try {
        const { default: qrcode } = await import("qrcode");
        qr = {
          url: receiverUrl,
          data: await qrcode.toDataURL(receiverUrl, {
            margin: 7,
            scale: 16,
            color: { dark: "#ffffff", light: "#050505" }
          })
        };
      } catch (error) {
        console.error("Could not generate QR code", error);
      }
    }
    const status = server.getStatus();
    response.json({
      token, settings, addresses, address, receiverUrl, qr: qr?.url === receiverUrl ? qr?.data : undefined,
      staticReceiverEnabled: Boolean(fixed), receiverLinkError,
      wavUrl: base && `${base}/listen.wav`, pcmUrl: base && `${base}/receiver-pcm`,
      capture: capture?.getState(), captureError, webRtcError, restarting, poweredOn,
      streaming: status.streaming,
      connectedReceivers: poweredOn ? connectedReceiverCount() : 0
    });
  });
  control.post("/settings", async (request, response) => {
    const { selection, address, mediaControls, staticReceiver } = request.body ?? {};
    if ((selection !== undefined && !isSelection(selection))
        || (address !== undefined && (typeof address !== "string" || (address && !server.refreshAddresses().includes(address))))
        || (mediaControls !== undefined && typeof mediaControls !== "boolean")
        || (staticReceiver !== undefined && typeof staticReceiver !== "boolean")) {
      response.sendStatus(400);
      return;
    }
    let fixed = settings.staticReceiver;
    if (staticReceiver === true && !fixed) {
      if (!networkReady) {
        response.status(409).json({ error: "Wait for the receiver to start before enabling a static link." });
        return;
      }
      fixed = { enabled: true, hostname: `wifi-audio-${randomUUID().replaceAll("-", "").slice(0, 12)}.local`,
        port: server.getStatus().port };
    } else if (fixed && staticReceiver !== undefined) {
      fixed = { ...fixed, enabled: staticReceiver };
    }
    if (selection !== undefined) {
      try {
        if (!capture) throw new Error("Capture is starting.");
        if (selection.mode === "specific-device"
            && !capture.getState().devices.some((device) => device.isActive && device.id === selection.deviceId)) {
          throw new Error("The selected device is unavailable.");
        }
        capture.updateSelection(selection);
      } catch (error) {
        response.status(409).json({ error: error instanceof Error ? error.message : String(error) });
        return;
      }
    }
    const previousStaticReceiver = settings.staticReceiver;
    const updated = { selection: selection ?? settings.selection, address: address ?? settings.address,
      mediaControls: mediaControls ?? settings.mediaControls, staticReceiver: fixed };
    settings = updated;
    try {
      await persist();
    } catch {
      if (settings === updated) settings = { ...updated, staticReceiver: previousStaticReceiver };
      response.status(500).json({ error: "Could not save the projector settings." });
      return;
    }
    syncMediaControls();
    refreshDiscovery(server.refreshAddresses());
    response.json({ ok: true });
  });
  control.post("/retry", (_request, response) => {
    restartAvailable = true;
    response.json({ ok: true });
    void startCapture();
  });
  control.post("/power", (request, response) => {
    const enabled = request.body?.enabled;
    if (typeof enabled !== "boolean") {
      response.status(400).json({ error: "A projection power state is required." });
      return;
    }
    if (enabled !== poweredOn) {
      poweredOn = enabled;
      projectionVersion++;
      receiverCountChanged();
      syncMediaControls();
      server.setProjectionEnabled(enabled);
      if (enabled) {
        restartAvailable = true;
        if (networkReady) void startCapture();
      } else {
        const previousCapture = capture;
        capture = undefined;
        restarting = false;
        captureError = "";
        previousCapture?.stop();
        sender?.close();
      }
    }
    response.json({ poweredOn });
  });
  control.post("/stop", (_request, response) => {
    response.once("finish", () => void stop());
    response.json({ ok: true });
  });

  let controlServer: ReturnType<typeof control.listen>;
  try {
    controlServer = await new Promise((resolve, reject) => {
      const listener = control.listen(39395, "127.0.0.1", () => resolve(listener));
      listener.once("error", reject);
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    const health = await fetch(`${controlOrigin}/health`, { signal: AbortSignal.timeout(2000) });
    if (!health.ok || (await health.json()).app !== "wifi-audio-projector-lightweight") throw error;
    return;
  }
  async function stop(): Promise<void> {
    if (stopping) return;
    stopping = true;
    receiverCountChanged();
    stopHostMediaControls();
    controlServer.close();
    capture?.stop();
    sender?.close();
    clearInterval(discoveryTimer);
    advertiser?.stop();
    server.close();
    await save;
    // The native WebRTC addon can retain event-loop handles after closing its tracks.
    process.exit(0);
  }
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
  if (portableHelper) {
    process.stdin.once("end", () => void stop());
    process.stdin.resume();
  }

  try {
    const preferredPort = Number(process.env.WIFI_AUDIO_WEB_PORT ?? 39394);
    const fixed = settings.staticReceiver;
    await server.listen(fixed?.enabled ? fixed.port : preferredPort);
    networkReady = true;
    syncMediaControls();
    refreshDiscovery(server.refreshAddresses());
    discoveryTimer = setInterval(() => {
      if (settings.staticReceiver?.enabled) refreshDiscovery(server.refreshAddresses());
    }, 5000).unref();
    server.setWebRtcAnswerHandler(async (offer, profile, onConnected) => {
      const version = projectionVersion;
      if (webRtcError) throw new Error(webRtcError);
      loadSender ??= import("./webrtc/nodeAudioSender.js")
        .then(({ NodeAudioSender }) => new NodeAudioSender(server.getStatus().session, receiverCountChanged))
        .catch((error: unknown) => {
          disableWebRtc(error);
          throw new Error(webRtcError);
        });
      const activeSender = await loadSender;
      if (!poweredOn || stopping || webRtcError || version !== projectionVersion) {
        throw new Error(webRtcError || "Projection stopped.");
      }
      sender = activeSender;
      const answer = await activeSender.createAnswer(offer, profile, onConnected);
      if (stopping || version !== projectionVersion) throw new Error("Projection stopped.");
      return answer;
    });
    await startCapture();
  } catch (error) {
    captureError = error instanceof Error ? error.message : String(error);
    console.error("Could not start the receiver service", error);
  }
}

void run().catch((error: unknown) => {
  console.error("The WiFi Audio Projector dashboard could not start", error);
  process.exitCode = 1;
});
