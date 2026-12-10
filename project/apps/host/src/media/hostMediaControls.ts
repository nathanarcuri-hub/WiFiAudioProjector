import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { HostMediaCommand, HostMediaStatus, HostPlaybackState } from "../types.js";

const MEDIA_PLAY_PAUSE_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Get-MediaSource([string]$id) {
  switch -Regex ($id) {
    'YouTube' { return 'YouTube' }
    'Spotify' { return 'Spotify' }
    'MSEdge|MicrosoftEdge' { return 'Microsoft Edge' }
    'Chrome' { return 'Google Chrome' }
    'Firefox' { return 'Firefox' }
    'ZuneMusic|MediaPlayer' { return 'Media Player' }
    'VLC|VideoLAN' { return 'VLC' }
    default { return ($id -replace '^.*[\\/]', '' -replace '_[^!]+!.*$', '' -replace '\.exe$', '') }
  }
}

function Get-MediaArtwork($thumbnail) {
  if ($null -eq $thumbnail) { return }
  $stream = $readStream = $original = $scaled = $graphics = $encoded = $null
  try {
    $streamTask = $getThumbnailTask.Invoke($null, @($thumbnail.OpenReadAsync()))
    if (!$streamTask.Wait(300)) { return }
    $stream = $streamTask.GetAwaiter().GetResult()
    $readStream = $asManagedStream.Invoke($null, @($stream))
    if ($readStream.Length -eq 0 -or $readStream.Length -gt 2097152) { return }
    Add-Type -AssemblyName System.Drawing
    $original = [System.Drawing.Image]::FromStream($readStream)
    $scale = [Math]::Min(1, 128 / [double][Math]::Max($original.Width, $original.Height))
    $width = [Math]::Max(1, [int][Math]::Round($original.Width * $scale))
    $height = [Math]::Max(1, [int][Math]::Round($original.Height * $scale))
    $scaled = [System.Drawing.Bitmap]::new($width, $height)
    $graphics = [System.Drawing.Graphics]::FromImage($scaled)
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.DrawImage($original, 0, 0, $width, $height)
    $encoded = [System.IO.MemoryStream]::new()
    $scaled.Save($encoded, [System.Drawing.Imaging.ImageFormat]::Png)
    return 'data:image/png;base64,' + [Convert]::ToBase64String($encoded.ToArray())
  } catch {
    # Media details and playback remain available when a thumbnail cannot be read.
  } finally {
    foreach ($item in @($graphics, $scaled, $original, $readStream, $encoded)) {
      if ($item -is [IDisposable]) { $item.Dispose() }
    }
  }
}

function Update-MediaSources {
  $current = [System.Collections.Generic.Dictionary[object,object]]::new()
  $deadline = [DateTimeOffset]::UtcNow.AddMilliseconds(120)
  foreach ($candidate in $manager.GetSessions()) {
    $entry = $null
    if (!$script:mediaSources.TryGetValue($candidate, [ref]$entry)) {
      $entry = @{ id = [Guid]::NewGuid().ToString('N'); source = Get-MediaSource $candidate.SourceAppUserModelId; title = $null; checked = [DateTimeOffset]::MinValue }
    }
    $remaining = [int][Math]::Floor(($deadline - [DateTimeOffset]::UtcNow).TotalMilliseconds)
    if ($action -eq 'status' -and $remaining -gt 0 -and ([DateTimeOffset]::UtcNow - $entry.checked).TotalSeconds -ge 4) {
      $entry.checked = [DateTimeOffset]::UtcNow
      try {
        $task = $getMetadataTask.Invoke($null, @($candidate.TryGetMediaPropertiesAsync()))
        if ($task.Wait($remaining)) { $entry.title = $task.GetAwaiter().GetResult().Title }
      } catch {}
    }
    $current[$candidate] = $entry
  }
  $script:mediaSources = $current
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
      $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*'
  } | Select-Object -First 1

  $managerTask = $asTask.MakeGenericMethod($managerType).Invoke($null, @($managerType::RequestAsync()))
  $manager = $managerTask.GetAwaiter().GetResult()
  $getActionTask = $asTask.MakeGenericMethod([bool])
  $metadataType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType=WindowsRuntime]
  $getMetadataTask = $asTask.MakeGenericMethod($metadataType)
  $thumbnailType = [Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType=WindowsRuntime]
  $getThumbnailTask = $asTask.MakeGenericMethod($thumbnailType)
  $randomAccessType = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
  $asManagedStream = [System.IO.WindowsRuntimeStreamExtensions].GetMethod('AsStream', [Type[]]@($randomAccessType))
  $script:mediaSources = [System.Collections.Generic.Dictionary[object,object]]::new()
  $artworkCache = @{}
  while ($null -ne ($line = [Console]::ReadLine())) {
    try {
      $action, $requestedSource = $line -split ' ', 2
      if ($action -eq 'pause-all') {
        $pending = [System.Collections.Generic.List[System.Threading.Tasks.Task[bool]]]::new()
        $failed = 0
        foreach ($candidate in $manager.GetSessions()) {
          try {
            if ($candidate.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing') {
              $pending.Add($getActionTask.Invoke($null, @($candidate.TryPauseAsync())))
            }
          } catch { $failed++ }
        }
        $wait = [System.Diagnostics.Stopwatch]::StartNew()
        foreach ($task in $pending) {
          try {
            $remaining = [int][Math]::Max(0, 2500 - $wait.ElapsedMilliseconds)
            if (!$task.Wait($remaining) -or !$task.Result) { $failed++ }
          } catch { $failed++ }
        }
        if ($failed) { throw "Could not pause $failed Windows media session(s)." }
        [Console]::WriteLine('OK {}')
        continue
      }
      if ($action -eq 'status' -or $requestedSource) { Update-MediaSources }
      $session = $null
      $selectedSource = $null
      if ($requestedSource) {
        foreach ($candidate in $script:mediaSources.GetEnumerator()) {
          if ($candidate.Value.id -eq $requestedSource) {
            $session = $candidate.Key
            $selectedSource = $requestedSource
            break
          }
        }
        if ($null -eq $session -and $action -ne 'status') {
          throw 'That source is no longer available on the PC.'
        }
      }
      if ($null -eq $session) { $session = $manager.GetCurrentSession() }
      if ($action -eq 'status') {
        $sources = @($script:mediaSources.Values | Sort-Object source, title, id | ForEach-Object {
          @{ id = $_.id; source = $_.source; title = $_.title }
        })
        $status = @{ playbackState = 'paused'; selectedSource = $selectedSource; sources = $sources }
      }
      if ($null -eq $session -and $action -eq 'status') {
        $status.nowPlaying = $null
        [Console]::WriteLine('OK ' + (ConvertTo-Json -InputObject $status -Depth 4 -Compress))
        continue
      }
      if ($null -eq $session) {
        throw 'Start playback in a media app on the PC first.'
      }

      $playbackInfo = $session.GetPlaybackInfo()
      $state = $playbackInfo.PlaybackStatus.ToString()
      $playback = switch ($state) {
        'Playing' { 'playing' }
        { $_ -in 'Paused', 'Stopped' } { 'paused' }
        default { 'unknown' }
      }
      if ($action -eq 'status') {
        $status.playbackState = $playback
        try {
          $metadataTask = $getMetadataTask.Invoke($null, @($session.TryGetMediaPropertiesAsync()))
          if ($metadataTask.Wait(160)) {
            $metadata = $metadataTask.GetAwaiter().GetResult()
            if ($null -eq $metadata -or [string]::IsNullOrWhiteSpace($metadata.Title)) {
              $status.nowPlaying = $null
            } else {
              $id = $session.SourceAppUserModelId
              $trackKey = ConvertTo-Json -InputObject @($id, $metadata.Title, $metadata.Artist, $metadata.AlbumTitle) -Compress
              if ($script:mediaSources.ContainsKey($session)) { $script:mediaSources[$session].title = $metadata.Title }
              if (!$artworkCache.ContainsKey($trackKey)) {
                if ($artworkCache.Count -ge 16) { $artworkCache.Clear() }
                $artworkCache[$trackKey] = @{ artwork = $null; id = $null; tried = [DateTimeOffset]::MinValue }
              }
              $cover = $artworkCache[$trackKey]
              if (!$cover.id -and $null -ne $metadata.Thumbnail -and ([DateTimeOffset]::UtcNow - $cover.tried).TotalSeconds -ge 4) {
                $cover.tried = [DateTimeOffset]::UtcNow
                try { $cover.artwork = [string](Get-MediaArtwork $metadata.Thumbnail) }
                catch { $cover.artwork = $null }
                if ($cover.artwork) { $cover.id = [Guid]::NewGuid().ToString('N') }
              }
              $track = @{ title = $metadata.Title; source = Get-MediaSource $id; artwork = $cover.artwork; artworkId = $cover.id }
              $timeline = $session.GetTimelineProperties()
              if ($null -ne $timeline) {
                $duration = ($timeline.EndTime - $timeline.StartTime).TotalSeconds
                if ($duration -gt 0 -and $duration -le 604800) {
                  $rate = if ($playbackInfo.PlaybackRate -gt 0) { $playbackInfo.PlaybackRate } else { 1 }
                  $position = ($timeline.Position - $timeline.StartTime).TotalSeconds
                  $age = ([DateTimeOffset]::UtcNow - $timeline.LastUpdatedTime).TotalSeconds
                  if ($playback -eq 'playing' -and $age -ge 0 -and $age -le 300) { $position += $age * $rate }
                  $track.duration = $duration
                  $track.position = [Math]::Max(0, [Math]::Min($position, $duration))
                  $track.rate = $rate
                }
              }
              $status.nowPlaying = $track
            }
          }
        } catch {
          # Some media apps provide state without publishing their metadata or timeline.
        }
        [Console]::WriteLine('OK ' + (ConvertTo-Json -InputObject $status -Depth 4 -Compress))
        continue
      }
      if (!(($action -eq 'play' -and $state -eq 'Playing') -or ($action -eq 'pause' -and $state -eq 'Paused'))) {
        $operation = switch ($action) {
          'play' { $session.TryPlayAsync() }
          'pause' { $session.TryPauseAsync() }
          'play-pause' { $session.TryTogglePlayPauseAsync() }
          default { throw 'Unknown Windows media action.' }
        }
        $actionTask = $getActionTask.Invoke($null, @($operation))
        if (!$actionTask.GetAwaiter().GetResult()) {
          throw 'The active media app on the PC did not accept the command.'
        }
      }
      $next = switch ($action) {
        'play' { 'playing' }
        'pause' { 'paused' }
        default {
          if ($playback -eq 'playing') { 'paused' }
          elseif ($playback -eq 'paused') { 'playing' }
          else { 'unknown' }
        }
      }
      [Console]::WriteLine('OK ' + (ConvertTo-Json -InputObject @{ playbackState = $next } -Compress))
    } catch {
      [Console]::WriteLine('ERROR ' + (ConvertTo-Json -InputObject $_.Exception.Message -Compress))
    }
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`.trim();

interface MediaWorker {
  child: ChildProcessWithoutNullStreams;
  finish?: (result: HostMediaStatus | Error) => void;
  pending?: Promise<HostMediaStatus>;
}

let worker: MediaWorker | undefined;
let statusRequest: { source?: string; result: Promise<HostMediaStatus> } | undefined;

function closeWorker(current: MediaWorker, error: Error): void {
  if (worker === current) worker = undefined;
  current.finish?.(error);
  current.child.stdin.destroy();
  current.child.kill();
}

export function warmHostMediaControls(): void {
  if (worker || process.platform !== "win32") return;

  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", MEDIA_PLAY_PAUSE_SCRIPT], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"]
  });
  const current: MediaWorker = { child };
  worker = current;
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (line: string) => { stderr = (stderr + line).slice(-4096); });
  child.once("close", () => {
    if (worker === current) worker = undefined;
    current.finish?.(new Error(stderr.trim() || "Windows media controls stopped responding."));
  });
  child.on("error", (error) => closeWorker(current, error));
  child.stdin.on("error", (error) => closeWorker(current, error));
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line.startsWith("OK ")) {
      try {
        current.finish?.(JSON.parse(line.slice(3)) as HostMediaStatus);
      } catch {
        current.finish?.(new Error("Windows media controls returned an invalid response."));
      }
    }
    else if (line.startsWith("ERROR ")) {
      let message: string;
      try {
        message = JSON.parse(line.slice(6)) as string;
      } catch {
        message = "The active media app on the PC did not accept the command.";
      }
      current.finish?.(new Error(message));
    }
  });
}

export function stopHostMediaControls(): void {
  if (worker) closeWorker(worker, new Error("Host media controls are not available."));
}

export async function controlHostMedia(action: HostMediaCommand, source?: string): Promise<HostPlaybackState | undefined> {
  if (action === "status") return (await readHostMediaStatus(source))?.playbackState;
  const current = worker;
  if (statusRequest) await statusRequest.result.catch(() => undefined);
  if (current && current !== worker) throw new Error("Host media controls are not available.");
  return (await sendMediaCommand(action, source)).playbackState;
}

export async function readHostMediaStatus(source?: string): Promise<HostMediaStatus | undefined> {
  if (statusRequest) return statusRequest.source === source ? statusRequest.result : undefined;
  if (worker?.finish) return undefined;
  const request = { source, result: sendMediaCommand("status", source) };
  statusRequest = request;
  try {
    return await request.result;
  } finally {
    if (statusRequest === request) statusRequest = undefined;
  }
}

export async function pausePlayingHostMedia(stillDisconnected: () => boolean): Promise<void> {
  // A status read or an explicit command may be finishing when the grace period ends.
  while (worker?.pending) await worker.pending.catch(() => undefined);
  if (stillDisconnected()) await sendMediaCommand("pause-all");
}

async function sendMediaCommand(action: HostMediaCommand | "pause-all", source?: string): Promise<HostMediaStatus> {
  if (process.platform !== "win32") throw new Error("Host media controls are only available on Windows.");
  if (source !== undefined && !/^[a-f0-9]{32}$/.test(source)) throw new Error("Invalid PC media source.");
  warmHostMediaControls();
  const current = worker;
  if (!current) throw new Error("Could not start Windows media controls.");
  if (current.finish) throw new Error("A PC media command is already in progress.");

  const pending = new Promise<HostMediaStatus>((resolve, reject) => {
    const timeout = setTimeout(() => closeWorker(current, new Error("The active media app on the PC did not respond.")), 5000);
    current.finish = (result) => {
      clearTimeout(timeout);
      current.finish = undefined;
      current.pending = undefined;
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
  });
  current.pending = pending;
  current.child.stdin.write(source ? `${action} ${source}\n` : `${action}\n`);
  return pending;
}
