const eqButton = document.getElementById('open-eq');
const eqDialog = document.getElementById('equalizer');
const mediaButton = document.getElementById('host-media-toggle');
const mediaLabel = document.getElementById('host-media-label');
const mediaFeedback = document.getElementById('host-media-feedback');
const settingsButton = document.getElementById('open-settings');
const settingsPanel = document.getElementById('receiver-settings');
const spectrum = document.getElementById('spectrum');
const spectrumCanvas = spectrum.getContext('2d');
const trackCard = document.getElementById('now-playing');
const trackRow = document.getElementById('now-playing-track');
const sourceDots = document.getElementById('media-source-dots');
const trackTitle = document.getElementById('now-playing-title');
const trackSource = document.getElementById('now-playing-source');
const trackArtwork = document.getElementById('now-playing-artwork');
const trackTimeline = document.getElementById('now-playing-timeline');
const trackPosition = document.getElementById('now-playing-position');
const trackDuration = document.getElementById('now-playing-duration');
const trackProgress = document.getElementById('now-playing-progress');
const quietBar = getComputedStyle(document.documentElement).getPropertyValue('--outline').trim();
const activeBar = getComputedStyle(spectrum).color;
const bandCount = 20;
const spectrumGateOpenPower = 10 ** (-56 / 10);
const spectrumGateClosePower = 10 ** (-62 / 10);
const spectrumFloorDb = -75;
const spectrumFullHeightDb = -14;
let hostMediaQueue = Promise.resolve();
let pausedFromMediaControl = false;
let receiverAudio;
let mediaControlToken;
let sessionKnown = false;
let lastSessionCheck = -Infinity;
let hostPlaybackState = 'unknown';
let playbackPoll;
let readingPlaybackState = false;
let mediaCommandsPending = 0;
let mediaRevision = 0;
let spectrumReading;
let spectrumTimer;
let spectrumEnabled = false;
let trackClock;
let trackTick;
let artworkId;
let selectedMediaSource = '';
let sourceNeedsSelection = false;
let sourceChoices = '';
let mediaSources = [];
let waitingForSource = false;
let sourceSwipe;

settingsButton.addEventListener('click', () => {
  settingsPanel.hidden = !settingsPanel.hidden;
  settingsButton.setAttribute('aria-expanded', String(!settingsPanel.hidden));
  settingsPanel.dispatchEvent(new Event('toggle'));
  if (!settingsPanel.hidden) settingsPanel.scrollIntoView({ block: 'nearest' });
});

function drawSpectrum() {
  if (!spectrumCanvas) return;
  const reading = activeSpectrumReading();
  const hasSignal = reading && isSpectrumSignalPresent(reading);
  if (hasSignal) reading.analyser.getFloatFrequencyData(reading.bins);
  const step = spectrum.width / bandCount;
  spectrumCanvas.clearRect(0, 0, spectrum.width, spectrum.height);
  for (let index = 0; index < bandCount; index++) {
    let peakDb = spectrumFloorDb;
    if (hasSignal) {
      const [start, end] = reading.bands[index];
      for (let bin = start; bin < end; bin++) peakDb = Math.max(peakDb, reading.bins[bin]);
    }
    const level = Math.min(1, (peakDb - spectrumFloorDb) / (spectrumFullHeightDb - spectrumFloorDb));
    const height = 3 + Math.round(level * (spectrum.height - 7));
    spectrumCanvas.fillStyle = height > 3 ? activeBar : quietBar;
    spectrumCanvas.fillRect(index * step + 2, spectrum.height - height - 2, step - 4, height);
  }
}

function activeSpectrumReading() {
  if (spectrumEnabled && (selectedMediaSource || hostPlaybackState !== 'paused') && !pausedFromMediaControl && !document.hidden) {
    return spectrumReading;
  }
}

function isSpectrumSignalPresent(reading) {
  const { analyser, samples } = reading;
  const time = analyser.context.currentTime;
  if (analyser.context.state !== 'running' || time === reading.lastContextTime) {
    reading.hasSignal = false;
    return false;
  }
  reading.lastContextTime = time;
  analyser.getFloatTimeDomainData(samples);
  let sum = 0;
  let squares = 0;
  for (const sample of samples) {
    sum += sample;
    squares += sample * sample;
  }
  // Subtract DC offset so a constant input does not light up the display.
  const power = squares / samples.length - (sum / samples.length) ** 2;
  const threshold = reading.hasSignal ? spectrumGateClosePower : spectrumGateOpenPower;
  reading.hasSignal = power >= threshold;
  return reading.hasSignal;
}

function syncSpectrum() {
  const active = spectrumCanvas && activeSpectrumReading();
  if (active && spectrumTimer === undefined) spectrumTimer = window.setInterval(drawSpectrum, 60);
  if (!active && spectrumTimer !== undefined) {
    window.clearInterval(spectrumTimer);
    spectrumTimer = undefined;
  }
  drawSpectrum();
}

document.addEventListener('visibilitychange', syncSpectrum);

export function attachAudioSpectrum(source, destination) {
  if (!spectrumCanvas) {
    if (destination) source.connect(destination);
    return;
  }
  const analyser = source.context.createAnalyser();
  analyser.fftSize = 512;
  analyser.smoothingTimeConstant = 0.65;
  const bins = new Float32Array(analyser.frequencyBinCount);
  const samples = new Float32Array(analyser.fftSize);
  const binWidth = source.context.sampleRate / analyser.fftSize;
  const bands = Array.from({ length: bandCount }, (_, index) => {
    const start = Math.max(1, Math.floor(90 * 85 ** (index / bandCount) / binWidth));
    const end = Math.max(start + 1, Math.ceil(90 * 85 ** ((index + 1) / bandCount) / binWidth));
    return [Math.min(start, bins.length - 1), Math.min(end, bins.length)];
  });
  source.connect(analyser);
  const silentOutput = destination ? undefined : source.context.createGain();
  if (silentOutput) {
    silentOutput.gain.value = 0;
    silentOutput.connect(source.context.destination);
  }
  analyser.connect(destination ?? silentOutput);
  spectrumReading = { analyser, bins, bands, samples, hasSignal: false, lastContextTime: undefined };
  syncSpectrum();
  return () => {
    source.disconnect(analyser);
    analyser.disconnect();
    silentOutput?.disconnect();
    if (spectrumReading?.analyser === analyser) {
      spectrumReading = undefined;
      syncSpectrum();
    }
  };
}

eqButton.addEventListener('click', () => {
  if (eqDialog.open) {
    eqDialog.close();
    return;
  }
  eqDialog.show();
  eqButton.setAttribute('aria-expanded', 'true');
  eqDialog.scrollIntoView({ block: 'nearest' });
});

eqDialog.addEventListener('close', () => {
  if (eqDialog.open) return;
  eqButton.setAttribute('aria-expanded', 'false');
  eqButton.focus({ preventScroll: true });
});

eqDialog.addEventListener('keydown', event => {
  if (event.key === 'Escape') eqDialog.close();
});

function chooseMediaSource(source) {
  if (mediaCommandsPending || (!sourceNeedsSelection && source === selectedMediaSource)) return;
  sourceNeedsSelection = false;
  selectedMediaSource = source;
  waitingForSource = true;
  mediaRevision++;
  pausedFromMediaControl = false;
  void resumeReceiverAudio(receiverAudio);
  renderMediaSources(mediaSources);
  showNowPlaying(null);
  updatePlaybackButton('unknown');
  syncSpectrum();
  syncMediaButton();
  void refreshPlaybackState();
}

function stepMediaSource(direction) {
  if (sourceDots.hidden) return;
  const ids = ['', ...mediaSources.map(source => source.id)];
  const next = sourceNeedsSelection
    ? ids[direction > 0 ? 0 : ids.length - 1]
    : ids[ids.indexOf(selectedMediaSource) + direction];
  if (next !== undefined) chooseMediaSource(next);
}

trackCard.addEventListener('pointerdown', event => {
  if (sourceDots.hidden || !event.isPrimary || event.button !== 0 || sourceDots.contains(event.target)) return;
  sourceSwipe = { id: event.pointerId, x: event.clientX, y: event.clientY };
  trackCard.setPointerCapture(event.pointerId);
});

trackCard.addEventListener('pointerup', event => {
  if (sourceSwipe?.id !== event.pointerId) return;
  const deltaX = event.clientX - sourceSwipe.x;
  const deltaY = event.clientY - sourceSwipe.y;
  sourceSwipe = undefined;
  if (Math.abs(deltaX) >= 36 && Math.abs(deltaX) > Math.abs(deltaY) * 1.4) {
    stepMediaSource(deltaX < 0 ? 1 : -1);
  }
});

trackCard.addEventListener('pointercancel', () => { sourceSwipe = undefined; });

sourceDots.addEventListener('keydown', event => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  stepMediaSource(event.key === 'ArrowRight' ? 1 : -1);
  sourceDots.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
});

mediaButton.addEventListener('click', async () => {
  const action = hostPlaybackState === 'playing' ? 'pause' : 'play';
  if (await sendHostMedia(action) && action === 'play' && pausedFromMediaControl) {
    pausedFromMediaControl = false;
    syncSpectrum();
    await resumeReceiverAudio(receiverAudio);
    navigator.mediaSession.playbackState = 'playing';
  }
});

function syncMediaButton() {
  const action = hostPlaybackState === 'playing' ? 'Pause' : 'Play';
  const label = sourceNeedsSelection ? 'Choose a source'
    : selectedMediaSource ? action : action + ' active PC media';
  const accessibleLabel = selectedMediaSource ? action + ' PC audio' : label;
  mediaButton.disabled = sourceNeedsSelection || waitingForSource || mediaCommandsPending > 0;
  mediaButton.setAttribute('aria-label', accessibleLabel);
  mediaButton.title = accessibleLabel;
  mediaLabel.textContent = label;
  for (const dot of sourceDots.children) dot.disabled = mediaCommandsPending > 0;
}

function sendHostMedia(action) {
  if (waitingForSource || sourceNeedsSelection) return Promise.resolve(false);
  const source = selectedMediaSource;
  mediaRevision++;
  mediaCommandsPending++;
  syncMediaButton();
  const result = hostMediaQueue.then(() => requestHostMedia(action, source)).finally(() => {
    mediaCommandsPending--;
    syncMediaButton();
  });
  hostMediaQueue = result.catch(() => {});
  return result;
}

async function requestHostMedia(action, source) {
  mediaFeedback.textContent = '';
  const request = new AbortController();
  const timeout = window.setTimeout(() => request.abort(), 7000);
  try {
    const disabledMessage = 'Turn on Media controls in the PC app’s Settings while projecting.';
    const refreshToken = async () => {
      const response = await fetch('/session', { cache: 'no-store', signal: request.signal });
      if (!response.ok) throw new Error('Could not reach the PC.');
      updateHostMediaToken(await response.json());
    };
    const send = () => fetch('/media/play-pause', {
      method: 'POST',
      signal: request.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Wifi-Audio-Projector-Token': mediaControlToken
      },
      body: JSON.stringify({ action, source: source || undefined })
    });
    if (!mediaControlToken) await refreshToken();
    if (!mediaControlToken) throw new Error(disabledMessage);
    let response = await send();
    if (response.status === 403) {
      // A rejected token means Windows has not acted on the command.
      updateHostMediaToken({});
      await refreshToken();
      if (!mediaControlToken) throw new Error(disabledMessage);
      response = await send();
    }
    if (response.status === 503) {
      updateHostMediaToken({});
      throw new Error(disabledMessage);
    }
    if (!response.ok) {
      const failure = await response.json().catch(() => ({}));
      throw new Error(failure.error || 'The PC did not accept the play/pause command.');
    }
    const outcome = await response.json().catch(() => ({}));
    const playbackState = outcome.playbackState ?? (action === 'pause' ? 'paused' : action === 'play' ? 'playing' : undefined);
    if (source === selectedMediaSource) updatePlaybackButton(playbackState);
    return true;
  } catch (error) {
    mediaFeedback.textContent = request.signal.aborted ? 'The PC did not respond.'
      : error instanceof Error ? error.message : 'Could not reach the PC.';
    return false;
  } finally {
    window.clearTimeout(timeout);
  }
}

export function updateHostMediaToken(session) {
  const token = session.capabilities?.mediaControls ? session.controlToken : undefined;
  lastSessionCheck = performance.now();
  if (sessionKnown && mediaControlToken === token) return;
  sessionKnown = true;
  mediaControlToken = token;
  if (!token) {
    sourceNeedsSelection ||= Boolean(selectedMediaSource);
    selectedMediaSource = '';
    waitingForSource = false;
    renderMediaSources([]);
    syncMediaButton();
    updatePlaybackButton('unknown');
    showNowPlaying(null);
  }
  syncPlaybackPolling();
}

function formatTrackTime(seconds) {
  const value = Math.floor(seconds);
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor(value / 60) % 60;
  const remainder = String(value % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${remainder}` : `${minutes}:${remainder}`;
}

function currentTrackPosition() {
  const elapsed = hostPlaybackState === 'playing' ? (performance.now() - trackClock.at) * trackClock.rate / 1000 : 0;
  return Math.min(trackClock.duration, trackClock.position + elapsed);
}

function paintTrackTimeline() {
  if (!trackClock) return;
  const position = currentTrackPosition();
  trackPosition.textContent = formatTrackTime(position);
  trackDuration.textContent = formatTrackTime(trackClock.duration);
  trackProgress.max = trackClock.duration;
  trackProgress.value = position;
}

function syncTrackClock() {
  window.clearInterval(trackTick);
  trackTick = undefined;
  if (!trackClock || document.hidden) return;
  paintTrackTimeline();
  if (hostPlaybackState === 'playing') trackTick = window.setInterval(paintTrackTimeline, 500);
}

function showNowPlaying(track) {
  if (track === undefined) return;
  if (sourceNeedsSelection && !sourceDots.hidden) {
    track = { title: 'Selected source unavailable', source: 'Tap a dot or swipe to choose another' };
  }
  if (!track?.title && !sourceDots.hidden) {
    const source = mediaSources.find(item => item.id === selectedMediaSource);
    track = { title: source?.title || source?.source || 'Active Windows media', source: source?.title ? source.source : '' };
  }
  trackRow.hidden = !track?.title;
  trackCard.hidden = trackRow.hidden && sourceDots.hidden;
  if (trackRow.hidden) {
    trackClock = undefined;
    trackTimeline.hidden = true;
    artworkId = undefined;
    trackArtwork.hidden = true;
    trackArtwork.removeAttribute('src');
    syncTrackClock();
    return;
  }
  trackTitle.textContent = track.title;
  trackSource.textContent = track.source || '';
  trackSource.hidden = !track.source;
  if (track.artworkId !== artworkId) {
    artworkId = track.artworkId;
    const validArtwork = typeof track.artwork === 'string' && track.artwork.startsWith('data:image/png;base64,');
    trackArtwork.hidden = !validArtwork;
    if (validArtwork) trackArtwork.src = track.artwork;
    else trackArtwork.removeAttribute('src');
  }
  const timed = Number.isFinite(track.position) && Number.isFinite(track.duration) && track.duration > 0;
  trackTimeline.hidden = !timed;
  trackClock = timed ? {
    duration: track.duration,
    position: Math.max(0, Math.min(track.position, track.duration)),
    rate: Number.isFinite(track.rate) && track.rate > 0 ? track.rate : 1,
    at: performance.now()
  } : undefined;
  syncTrackClock();
}

function renderMediaSources(sources) {
  mediaSources = sources;
  const choices = JSON.stringify(sources);
  if (sourceChoices !== choices) {
    sourceChoices = choices;
    const entries = [{ id: '', label: 'Active Windows media' }, ...sources.map(({ id, source, title }) => ({
      id, label: title && source ? `${title} · ${source}` : title || source || 'PC media session'
    }))];
    sourceDots.replaceChildren(...entries.map(({ id, label }) => {
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.className = 'source-dot';
      dot.dataset.source = id;
      dot.title = label;
      dot.setAttribute('aria-label', label);
      dot.addEventListener('click', () => chooseMediaSource(id));
      return dot;
    }));
  }
  for (const dot of sourceDots.children) {
    dot.setAttribute('aria-pressed', String(!sourceNeedsSelection && dot.dataset.source === selectedMediaSource));
  }
  sourceDots.hidden = !mediaControlToken || (sources.length < 2 && !selectedMediaSource && !sourceNeedsSelection);
  trackCard.classList.toggle('source-carousel', !sourceDots.hidden);
  trackCard.hidden = trackRow.hidden && sourceDots.hidden;
}

function updatePlaybackButton(state) {
  if (!['playing', 'paused', 'unknown'].includes(state)) return;
  if (hostPlaybackState === state) return;
  if (trackClock) {
    trackClock.position = currentTrackPosition();
    trackClock.at = performance.now();
  }
  hostPlaybackState = state;
  if (selectedMediaSource && spectrumEnabled && navigator.mediaSession) {
    navigator.mediaSession.playbackState = state === 'unknown' ? 'none' : state;
  }
  mediaButton.dataset.playback = state;
  syncMediaButton();
  syncSpectrum();
  syncTrackClock();
}

async function refreshPlaybackState() {
  if (readingPlaybackState || mediaCommandsPending || document.hidden) return;
  if (!mediaControlToken && performance.now() - lastSessionCheck < 6000) return;
  readingPlaybackState = true;
  const token = mediaControlToken;
  const source = selectedMediaSource;
  const revision = mediaRevision;
  const request = new AbortController();
  const timeout = window.setTimeout(() => request.abort(), 3000);
  try {
    if (!token) {
      const session = await fetch('/session', { cache: 'no-store', signal: request.signal });
      if (session.ok && revision === mediaRevision) updateHostMediaToken(await session.json());
      else lastSessionCheck = performance.now();
      return;
    }
    const params = new URLSearchParams();
    if (artworkId) params.set('artwork', artworkId);
    if (source) params.set('source', source);
    const endpoint = params.size ? '/media/status?' + params : '/media/status';
    const response = await fetch(endpoint, {
      cache: 'no-store',
      headers: { 'X-Wifi-Audio-Projector-Token': token },
      signal: request.signal
    });
    const result = response.ok ? await response.json() : {};
    if (mediaControlToken !== token || revision !== mediaRevision) return;
    if (response.status === 403 || response.status === 503) updateHostMediaToken({});
    else {
      if (Array.isArray(result.sources)) {
        const previousSource = selectedMediaSource;
        if (source && !result.selectedSource) sourceNeedsSelection = true;
        selectedMediaSource = result.selectedSource || '';
        renderMediaSources(result.sources);
        if (previousSource !== selectedMediaSource) syncSpectrum();
        waitingForSource = false;
        syncMediaButton();
      }
      updatePlaybackButton(sourceNeedsSelection ? 'unknown' : result.playbackState);
      showNowPlaying(sourceNeedsSelection ? null : result.nowPlaying);
    }
  } catch {
    // The command button remains available during a temporary status request failure.
  } finally {
    window.clearTimeout(timeout);
    readingPlaybackState = false;
    if (waitingForSource && revision !== mediaRevision) void refreshPlaybackState();
  }
}

function syncPlaybackPolling() {
  if (playbackPoll !== undefined) window.clearInterval(playbackPoll);
  playbackPoll = undefined;
  syncTrackClock();
  if (!sessionKnown || document.hidden) return;
  void refreshPlaybackState();
  playbackPoll = window.setInterval(refreshPlaybackState, 2000);
}

document.addEventListener('visibilitychange', syncPlaybackPolling);

export function newListenerId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function playDisconnectChime(context) {
  if (context?.state !== 'running') return;
  const duration = 0.20;
  try {
    const buffer = context.createBuffer(1, Math.round(context.sampleRate * duration), context.sampleRate);
    const samples = buffer.getChannelData(0);
    const notes = [
      { frequency: 783.991, start: 0, level: 0.15 },
      { frequency: 523.251, start: 0.08, level: 0.10 }
    ];
    for (const { frequency, start, level } of notes) {
      const firstSample = Math.round(start * context.sampleRate);
      for (let index = firstSample; index < samples.length; index++) {
        const time = (index - firstSample) / context.sampleRate;
        const fade = Math.min(1, time / 0.005, (samples.length - 1 - index) / (0.016 * context.sampleRate));
        const phase = 2 * Math.PI * frequency * time;
        samples[index] += level * fade * Math.exp(-32 * time) * (Math.sin(phase) + 0.09 * Math.sin(2 * phase));
      }
    }
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.onended = () => source.disconnect();
    source.start();
    return duration;
  } catch {
    // Disconnecting should still work when the browser cannot render the cue.
  }
}

export function resumeReceiverAudio(audio) {
  if (audio?.paused && !pausedFromMediaControl) return audio.play().catch(() => undefined);
}

export function registerReceiverMediaSession({ audio, album, isActive, start, stop }) {
  if (!('mediaSession' in navigator)) return;
  receiverAudio = audio;
  const session = navigator.mediaSession;
  try {
    session.metadata = new MediaMetadata({ title: 'WifiAudioProjector', artist: 'Receiver', album });
    session.playbackState = pausedFromMediaControl ? 'paused' : 'playing';
    session.setActionHandler('play', async () => {
      if (waitingForSource || sourceNeedsSelection) return;
      if (!isActive()) {
        await start();
        return;
      }
      const accepted = await sendHostMedia('play');
      if (!isActive() || (!accepted && pausedFromMediaControl)) return;
      pausedFromMediaControl = false;
      syncSpectrum();
      await resumeReceiverAudio(audio);
      if (isActive()) session.playbackState = 'playing';
    });
    session.setActionHandler('pause', async () => {
      if (!isActive() || waitingForSource || sourceNeedsSelection) return;
      if (selectedMediaSource) {
        await sendHostMedia('pause');
        return;
      }
      pausedFromMediaControl = true;
      syncSpectrum();
      audio.pause();
      session.playbackState = 'paused';
      if (!(await sendHostMedia('pause')) && isActive()) await stop();
    });
    session.setActionHandler('stop', () => void stop());
  } catch {
    // The receiver still works when the browser cannot register media actions.
  }
}

export function renderReceiverPower(button, poweredOn) {
  if (!poweredOn) pausedFromMediaControl = false;
  button.setAttribute('aria-pressed', String(poweredOn));
  button.title = poweredOn ? 'Turn receiver off' : 'Turn receiver on';
  spectrumEnabled = poweredOn;
  syncSpectrum();
}
