import { attachAudioSpectrum, newListenerId, playDisconnectChime, registerReceiverMediaSession, renderReceiverPower, resumeReceiverAudio, updateHostMediaToken } from './receiver-controls.js';

const stateEl = document.getElementById('state');
const sessionEl = document.getElementById('session');
const endpointEl = document.getElementById('endpoint');
const toggleButton = document.getElementById('toggle');
const audioEl = document.getElementById('audio');
const noteEl = document.getElementById('note');
const metaBlockEl = document.getElementById('meta-block');
const diagnostics = document.getElementById('receiver-settings');
const compatibility = document.getElementById('compatibility');
const stability = document.getElementById('stable');
const bassSliderEl = document.getElementById('bass');
const midSliderEl = document.getElementById('mid');
const trebleSliderEl = document.getElementById('treble');
const bassValueEl = document.getElementById('bass-value');
const midValueEl = document.getElementById('mid-value');
const trebleValueEl = document.getElementById('treble-value');

const eqStorageKey = 'wifi-audio-projector:eq';
const receiverProfileId = 'balanced';
const offerUrl = `${location.origin}/webrtc/offer?profile=${encodeURIComponent(receiverProfileId)}`;

const eq = loadEqSettings();
const telemetry = createTelemetry();

let sessionInfo;
let peerConnection;
let audioContext;
let detachSpectrum;
let mediaElementSource;
let preampNode;
let bassFilter;
let midFilter;
let trebleFilter;
let statsTimer;
let wakeLock;
let playing = false;
let wasConnected = false;
let attempt;
let retryUsed = false;
let listenerId;
let connectionTimer;
let disconnectTimer;

endpointEl.textContent = offerUrl;
audioEl.autoplay = true;
audioEl.playsInline = true;
try {
  stability.checked = localStorage.getItem('wifi-audio-projector:stability') === 'true';
} catch {
  // Storage can be disabled.
}
stability.addEventListener('change', () => {
  try {
    localStorage.setItem('wifi-audio-projector:stability', String(stability.checked));
  } catch {
    // The setting still applies to this page.
  }
  if (peerConnection) tuneReceiver(peerConnection.getReceivers()[0]);
});
diagnostics.addEventListener('toggle', startStatsPolling);

updateEqUi();
updateTelemetryUi();
renderReceiverPower(toggleButton, false);

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}

bassSliderEl?.addEventListener('input', () => updateEqBand('bass', Number(bassSliderEl.value)));
midSliderEl?.addEventListener('input', () => updateEqBand('mid', Number(midSliderEl.value)));
trebleSliderEl?.addEventListener('input', () => updateEqBand('treble', Number(trebleSliderEl.value)));

toggleButton.addEventListener('click', async () => {
  if (playing) {
    await stopPlayback();
    return;
  }

  retryUsed = false;
  compatibility.hidden = true;
  await startPlayback();
});

document.addEventListener('visibilitychange', () => {
  startStatsPolling();
  if (!document.hidden && playing) {
    void requestWakeLock();
    if (audioContext?.state === 'suspended') {
      void audioContext.resume();
    }
    void resumeReceiverAudio(audioEl);
  }
});

window.addEventListener('beforeunload', () => {
  void stopPlayback({ preserveUi: true, quiet: true });
});

function createTelemetry() {
  return {
    startedAtMs: 0,
    connectionState: 'Idle',
    iceConnectionState: 'new',
    bytesReceived: 0,
    bitrateKbps: 0,
    packetsLost: 0,
    packetsReceived: 0,
    jitterMs: Number.NaN,
    concealedSamples: 0,
    removedSamplesForAcceleration: 0,
    insertedSamplesForDeceleration: 0,
    framesDecoded: 0,
    codec: 'n/a'
  };
}

function resetTelemetry() {
  telemetry.startedAtMs = performance.now();
  telemetry.connectionState = 'Negotiating';
  telemetry.iceConnectionState = 'new';
  telemetry.bytesReceived = 0;
  telemetry.bitrateKbps = 0;
  telemetry.packetsLost = 0;
  telemetry.packetsReceived = 0;
  telemetry.jitterMs = Number.NaN;
  telemetry.concealedSamples = 0;
  telemetry.removedSamplesForAcceleration = 0;
  telemetry.insertedSamplesForDeceleration = 0;
  telemetry.framesDecoded = 0;
  telemetry.codec = 'n/a';
}

function clampEqValue(value) {
  return Math.max(-12, Math.min(12, Math.round(Number(value) || 0)));
}

function loadEqSettings() {
  const defaults = { bass: 0, mid: 0, treble: 0 };

  try {
    const raw = localStorage.getItem(eqStorageKey);
    if (!raw) {
      return defaults;
    }

    const parsed = JSON.parse(raw);
    return {
      bass: clampEqValue(parsed?.bass),
      mid: clampEqValue(parsed?.mid),
      treble: clampEqValue(parsed?.treble)
    };
  } catch {
    return defaults;
  }
}

function saveEqSettings() {
  try {
    localStorage.setItem(eqStorageKey, JSON.stringify(eq));
  } catch {
    // Ignore storage failures.
  }
}

function formatEqValue(value) {
  const normalized = clampEqValue(value);
  return `${normalized > 0 ? '+' : ''}${normalized} dB`;
}

function dbToGain(db) {
  return Math.pow(10, db / 20);
}

function smoothAudioParam(param, value) {
  if (!param) {
    return;
  }

  if (!audioContext || audioContext.state === 'closed') {
    param.value = value;
    return;
  }

  const now = audioContext.currentTime;
  param.cancelScheduledValues(now);
  param.setTargetAtTime(value, now, 0.01);
}

function computePreampDb() {
  const highestBoost = Math.max(eq.bass, eq.mid, eq.treble, 0);
  return -Math.min(9, highestBoost * 0.75);
}

function updateEqUi() {
  if (bassSliderEl) {
    bassSliderEl.value = String(eq.bass);
  }
  if (midSliderEl) {
    midSliderEl.value = String(eq.mid);
  }
  if (trebleSliderEl) {
    trebleSliderEl.value = String(eq.treble);
  }
  if (bassValueEl) {
    bassValueEl.textContent = formatEqValue(eq.bass);
  }
  if (midValueEl) {
    midValueEl.textContent = formatEqValue(eq.mid);
  }
  if (trebleValueEl) {
    trebleValueEl.textContent = formatEqValue(eq.treble);
  }
}

function applyEqSettings() {
  updateEqUi();
  saveEqSettings();

  if (!preampNode || !bassFilter || !midFilter || !trebleFilter) {
    return;
  }

  smoothAudioParam(preampNode.gain, dbToGain(computePreampDb()));
  smoothAudioParam(bassFilter.gain, eq.bass);
  smoothAudioParam(midFilter.gain, eq.mid);
  smoothAudioParam(trebleFilter.gain, eq.treble);
}

function updateEqBand(band, value) {
  eq[band] = clampEqValue(value);
  applyEqSettings();
}

async function loadSession(signal) {
  if (sessionInfo) {
    return sessionInfo;
  }

  const response = await fetch('/session', { signal });
  if (!response.ok) throw new Error('Waiting for the host');
  sessionInfo = await response.json();
  updateHostMediaToken(sessionInfo);
  sessionEl.textContent = `${sessionInfo.codec.toUpperCase()} / ${sessionInfo.sampleRate} Hz / ${sessionInfo.channels} channels / ${sessionInfo.bitsPerSample}-bit / ${sessionInfo.frameDurationMs} ms frames`;
  updateTelemetryUi();
  return sessionInfo;
}

function setState(text, showMessage = false) {
  stateEl.textContent = text;
  stateEl.classList.toggle('sr-only', !showMessage);
}

async function ensureAudioGraph() {
  if (audioContext) {
    return;
  }

  audioContext = new AudioContext({ latencyHint: 'interactive' });
  preampNode = audioContext.createGain();
  bassFilter = audioContext.createBiquadFilter();
  midFilter = audioContext.createBiquadFilter();
  trebleFilter = audioContext.createBiquadFilter();

  bassFilter.type = 'lowshelf';
  bassFilter.frequency.value = 180;
  midFilter.type = 'peaking';
  midFilter.frequency.value = 1400;
  midFilter.Q.value = 0.9;
  trebleFilter.type = 'highshelf';
  trebleFilter.frequency.value = 4200;

  preampNode.connect(bassFilter);
  bassFilter.connect(midFilter);
  midFilter.connect(trebleFilter);
  trebleFilter.connect(audioContext.destination);

  applyEqSettings();
}

function attachMediaElementSource() {
  if (!audioContext || mediaElementSource) {
    return;
  }

  mediaElementSource = audioContext.createMediaElementSource(audioEl);
  mediaElementSource.connect(preampNode);
}

function tuneOpusSdp(sdp) {
  if (!sdp) {
    return sdp;
  }

  const payloadMatch = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
  if (!payloadMatch) {
    return sdp;
  }

  const payloadType = payloadMatch[1];
  const fmtpPattern = new RegExp(`a=fmtp:${payloadType} ([^\\r\\n]*)`);
  const preferred = 'stereo=1;sprop-stereo=1;minptime=10;maxaveragebitrate=256000;maxplaybackrate=48000;useinbandfec=1;usedtx=0';

  if (fmtpPattern.test(sdp)) {
    sdp = sdp.replace(fmtpPattern, `a=fmtp:${payloadType} ${preferred}`);
  } else {
    sdp = sdp.replace(new RegExp(`a=rtpmap:${payloadType} opus/48000/2`), `$&\r\na=fmtp:${payloadType} ${preferred}`);
  }

  if (/a=ptime:/m.test(sdp)) {
    sdp = sdp.replace(/a=ptime:\d+/m, 'a=ptime:10');
  } else {
    sdp = sdp.replace(/(m=audio .*\r\n)/, '$1a=ptime:10\r\n');
  }

  if (/a=maxptime:/m.test(sdp)) {
    sdp = sdp.replace(/a=maxptime:\d+/m, 'a=maxptime:20');
  } else {
    sdp = sdp.replace(/(a=ptime:10\r\n)/, '$1a=maxptime:20\r\n');
  }

  return sdp;
}

function waitForIceGatheringComplete(connection, signal) {
  if (connection.iceGatheringState === 'complete') {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const abort = () => {
      connection.removeEventListener('icegatheringstatechange', handleChange);
      reject(signal.reason);
    };
    const handleChange = () => {
      if (connection.iceGatheringState === 'complete') {
        connection.removeEventListener('icegatheringstatechange', handleChange);
        signal.removeEventListener('abort', abort);
        resolve();
      }
    };
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    connection.addEventListener('icegatheringstatechange', handleChange);
  });
}

function formatLatencyValue(milliseconds) {
  return Number.isFinite(milliseconds) ? `${milliseconds.toFixed(1)} ms` : 'n/a';
}

function formatRuntimeValue() {
  if (!telemetry.startedAtMs) {
    return '0.0 s';
  }

  return `${((performance.now() - telemetry.startedAtMs) / 1000).toFixed(1)} s`;
}

function formatMetaBlock() {
  const sessionText = sessionInfo
    ? `${sessionInfo.codec.toUpperCase()} / ${sessionInfo.sampleRate} Hz / ${sessionInfo.channels} ch / ${sessionInfo.bitsPerSample}-bit / ${sessionInfo.frameDurationMs} ms`
    : 'Session unavailable';

  return [
    'WebRTC audio path with browser-managed jitter handling.',
    `Runtime: ${formatRuntimeValue()}`,
    `Signal Path: WebRTC / Opus`,
    `Session: ${sessionText}`,
    `State: ${telemetry.connectionState}`,
    `ICE: ${telemetry.iceConnectionState}`,
    `Bitrate: ${telemetry.bitrateKbps.toFixed(1)} kbps`,
    `Packets: ${telemetry.packetsReceived}`,
    `Lost: ${telemetry.packetsLost}`,
    `Jitter: ${formatLatencyValue(telemetry.jitterMs)}`,
    `Concealed Samples: ${telemetry.concealedSamples}`,
    `Stretch Drops: ${telemetry.removedSamplesForAcceleration}`,
    `Stretch Inserts: ${telemetry.insertedSamplesForDeceleration}`,
    `Frames Decoded: ${telemetry.framesDecoded}`,
    `Codec: ${telemetry.codec}`,
    `Audio Context Rate: ${audioContext?.sampleRate ?? 'n/a'} Hz`,
    `Endpoint: ${offerUrl}`
  ].join('\n');
}

function updateTelemetryUi() {
  if (!metaBlockEl) {
    return;
  }

  metaBlockEl.textContent = formatMetaBlock();
}

async function pollStats() {
  if (!peerConnection) {
    return;
  }

  try {
    const stats = await peerConnection.getStats();
    let inbound;
    let codec;

    for (const report of stats.values()) {
      if (report.type === 'inbound-rtp' && report.kind === 'audio') {
        inbound = report;
        if (report.codecId) {
          codec = stats.get(report.codecId);
        }
        break;
      }
    }

    if (!inbound) {
      updateTelemetryUi();
      return;
    }

    const nextBytesReceived = Number(inbound.bytesReceived ?? telemetry.bytesReceived);
    const nowMs = performance.now();

    if (telemetry.startedAtMs && telemetry.bytesReceived > 0 && nextBytesReceived >= telemetry.bytesReceived) {
      const elapsedMs = Math.max(1, nowMs - telemetry.startedAtMs);
      telemetry.bitrateKbps = (nextBytesReceived * 8) / elapsedMs;
    }

    telemetry.bytesReceived = nextBytesReceived;
    telemetry.packetsLost = Number(inbound.packetsLost ?? telemetry.packetsLost);
    telemetry.packetsReceived = Number(inbound.packetsReceived ?? telemetry.packetsReceived);
    telemetry.jitterMs = typeof inbound.jitter === 'number' ? inbound.jitter * 1000 : telemetry.jitterMs;
    telemetry.concealedSamples = Number(inbound.concealedSamples ?? telemetry.concealedSamples);
    telemetry.removedSamplesForAcceleration = Number(
      inbound.removedSamplesForAcceleration ?? telemetry.removedSamplesForAcceleration
    );
    telemetry.insertedSamplesForDeceleration = Number(
      inbound.insertedSamplesForDeceleration ?? telemetry.insertedSamplesForDeceleration
    );
    telemetry.framesDecoded = Number(inbound.framesDecoded ?? telemetry.framesDecoded);
    telemetry.codec = codec?.mimeType ?? telemetry.codec;
    updateTelemetryUi();
  } catch {
    updateTelemetryUi();
  }
}

function startStatsPolling() {
  stopStatsPolling();
  if (!playing || diagnostics.hidden || document.hidden) return;
  statsTimer = window.setInterval(() => {
    void pollStats();
  }, 1000);
}

function stopStatsPolling() {
  if (!statsTimer) {
    return;
  }

  window.clearInterval(statsTimer);
  statsTimer = undefined;
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator)) {
    return;
  }

  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      wakeLock = undefined;
    });
  } catch {
    // Ignore wake lock failures.
  }
}

async function releaseWakeLock() {
  if (!wakeLock) {
    return;
  }

  try {
    await wakeLock.release();
  } catch {
    // Ignore release failures.
  }

  wakeLock = undefined;
}

function applyMediaSession() {
  registerReceiverMediaSession({
    audio: audioEl,
    album: 'WebRTC',
    isActive: () => playing,
    start: startPlayback,
    stop: stopPlayback
  });
}

function tuneReceiver(receiver) {
  if (!receiver) return;
  const delay = stability.checked ? 80 : 20;
  try {
    if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = delay;
    if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = delay / 1000;
  } catch {
    // Playback can continue when the browser ignores buffering hints.
  }
}

function clearConnection() {
  detachSpectrum?.();
  detachSpectrum = undefined;
  const pending = attempt;
  attempt = undefined;
  pending?.abort();
  clearTimeout(connectionTimer);
  connectionTimer = undefined;
  clearTimeout(disconnectTimer);
  disconnectTimer = undefined;
  const connection = peerConnection;
  peerConnection = undefined;
  connection?.close();
  audioEl.pause();
  audioEl.srcObject = null;
  stopStatsPolling();
}

function failAttempt(current, message) {
  if (current !== attempt || !playing) return;
  clearConnection();
  if (!retryUsed) {
    retryUsed = true;
    void startPlayback(true);
    return;
  }
  void stopPlayback({ preserveUi: true });
  setState(message, true);
  compatibility.hidden = false;
}

function handleConnectionStateChange(connection, current) {
  if (current !== attempt) return;
  telemetry.connectionState = connection.connectionState;
  telemetry.iceConnectionState = connection.iceConnectionState;
  const states = [connection.connectionState, connection.iceConnectionState];
  if (states.includes('failed')) {
    failAttempt(current, 'The low-latency connection failed.');
  } else if (states.includes('disconnected')) {
    setState('Reconnecting…');
    disconnectTimer ??= setTimeout(() => failAttempt(current, 'The stream disconnected.'), 3000);
  } else if (connection.connectionState === 'connected') {
    wasConnected = true;
    clearTimeout(disconnectTimer);
    disconnectTimer = undefined;
    if (connectionTimer === undefined) setState('Playing');
  }
  updateTelemetryUi();
}

async function startPlayback(retry = false) {
  if (!retry) listenerId = newListenerId();
  playing = true;
  renderReceiverPower(toggleButton, true);
  const current = new AbortController();
  attempt = current;
  connectionTimer = setTimeout(() => failAttempt(current, 'Waiting for the host. Try again or use compatibility mode.'), 12000);
  resetTelemetry();
  setState(retry ? 'Retrying connection…' : 'Connecting…');
  updateTelemetryUi();
  try {
    await ensureAudioGraph();
    if (attempt !== current) return;
    await audioContext.resume();
    if (attempt !== current) return;
    await loadSession(current.signal);
    if (attempt !== current) return;
    const connection = new RTCPeerConnection({ bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
    peerConnection = connection;
    const transceiver = connection.addTransceiver('audio', { direction: 'recvonly' });
    tuneReceiver(transceiver.receiver);

    connection.ontrack = async (event) => {
      if (attempt !== current) return;
      audioEl.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      try {
        attachMediaElementSource();
        detachSpectrum?.();
        detachSpectrum = attachAudioSpectrum(audioContext.createMediaStreamSource(audioEl.srcObject));
        await audioEl.play();
      } catch (error) {
        if (attempt !== current) return;
        if (error?.name === 'NotAllowedError') {
          void stopPlayback({ preserveUi: true });
          setState('Turn on receiver power to allow audio.', true);
        } else {
          failAttempt(current, 'The browser could not start audio.');
        }
        return;
      }
      if (attempt !== current) return;
      clearTimeout(connectionTimer);
      connectionTimer = undefined;
      setState('Playing');
      applyMediaSession();
      startStatsPolling();
      void requestWakeLock();
    };
    connection.onconnectionstatechange = () => handleConnectionStateChange(connection, current);
    connection.oniceconnectionstatechange = () => handleConnectionStateChange(connection, current);
    const offer = await connection.createOffer({ offerToReceiveAudio: true });
    offer.sdp = tuneOpusSdp(offer.sdp);
    await connection.setLocalDescription(offer);
    await waitForIceGatheringComplete(connection, current.signal);
    const endpoint = new URL(offerUrl);
    endpoint.searchParams.set('listenerId', listenerId);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(connection.localDescription),
      signal: current.signal
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || 'Low-latency negotiation failed.');
    }
    const answer = await response.json();
    answer.sdp = tuneOpusSdp(answer.sdp);
    await connection.setRemoteDescription(answer);
  } catch (error) {
    failAttempt(current, error instanceof Error ? error.message : 'Unable to start low-latency audio.');
  }
}

async function stopPlayback(options = {}) {
  const { preserveUi = false, quiet = false } = options;
  const shouldChime = wasConnected && !quiet;

  playing = false;
  wasConnected = false;
  clearConnection();
  if (shouldChime) playDisconnectChime(audioContext);
  renderReceiverPower(toggleButton, false);

  if (!preserveUi) {
    setState('Stopped');
    noteEl.textContent = 'Tap play to reconnect to the direct low-latency audio path.';
  }

  await releaseWakeLock();

  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.playbackState = 'paused';
    } catch {
      // Ignore media session failures.
    }
  }

  updateTelemetryUi();
}

loadSession().catch(() => {
  sessionEl.textContent = 'Session unavailable';
  updateTelemetryUi();
});

