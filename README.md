# WifiAudioProjector

Stream your Windows PC's audio over your local network to a phone, tablet, or another computer. Scan the QR code and listen in a browser, including through headphones paired with the receiving device.

<<<<<<< HEAD
**[Download WifiAudioProjector.Exe from GitHub Releases](https://github.com/nathanarcuri-hub/WiFiAudioProjector/releases)**
=======
<img src="wap_icon.png" width="180">

<img src="wap.png" width="700">
>>>>>>> 8b782911ee92a444152fd9ede5f593e16e53fad3

| Windows host | Browser receiver |
| :---: | :---: |
| <img src="release/WAP_Host.png" width="240" alt="Windows host showing its connection QR code, power button, and one connected receiver"> | <img src="release/WAP_Receiver.jpg" width="240" alt="Phone receiver showing the spectrum, a Now Playing thumbnail, and the playback controls"> |

<<<<<<< HEAD
## Quick start

1. Download and run **WifiAudioProjector.Exe** on a Windows x64 PC. It's a single portable file that unpacks its bundled runtime into your Windows user cache on first launch. The host needs no installer, and the receiver opens in your browser.
2. Connect the receiving device to the same local network as the PC. Scan the QR code displayed by your running app or use the host's copy icon to share its link. Clicking the QR code opens that link in the PC's browser.
3. Tap the receiver's **power** button to start listening. Use a separate device for playback to avoid sending the receiver's sound back into the stream.

## Host controls

- **Power** stops or resumes projection. Closing the window exits the app and disconnects receivers. The status dot shows whether projection is ready and displays the number of connected receivers.
- **Settings** lets you follow the Windows default playback device, choose a specific device, capture all active playback devices, choose a LAN address, or copy fallback links for PCM and VLC.
- **Static receiver** keeps the QR code and link stable across restarts and IP address changes using a local `.local` name and a saved port.
- **Media controls** enables receiver Play/Pause, Now Playing, and headset media actions supported by the receiver browser. This setting is off by default.
- The PC plays a short chime when a browser receiver connects. The receiver plays a local chime when it disconnects. With projection still on, once the last receiver has been gone for four seconds, the host sends one explicit Pause command to each Windows media session that's playing.

## Receiver controls

- The power, playback, and equalizer controls stay pinned at the bottom. The spectrum above Now Playing shows incoming audio. The gear opens settings, diagnostics, and fallback links.
- **Play/Pause** controls a PC media session. Now Playing shows the source app, title, thumbnail, and progress when Windows provides them. Live streams may have no timeline.
- When Windows exposes multiple sessions, swipe the Now Playing card or tap a dot to pick the source for Play/Pause and supported headset commands. The first dot follows the active Windows media session. If your selected source disappears, choose another to re-enable playback controls. The receiver continues to play the PC's captured audio mix.
- The standard receiver uses WebRTC. **Compatibility mode** opens the PCM receiver. **WAV link for VLC** is available under **Other ways to listen**.

## Troubleshooting

| Problem | What to check |
| --- | --- |
| The QR link won't open | Check that projection is on and both devices share the same local network. Guest Wi-Fi may block communication between devices. If Windows prompts for firewall access, allow it on your trusted private network. |
| The `.local` link fails or an old QR stops working | Turn off **Static receiver** and scan the current QR to use the LAN address. If you want the saved static link back and its port is busy, free the port and restart the app. |
| Connected but silent | Tap receiver **power**, play audio on the PC, and check Windows' output device and the receiving device's volume or headphone output. In host Settings, choose the playback device explicitly if **Follow Windows default** points to the wrong one. |
| Playback stutters or WebRTC fails | Open the receiver gear and try **Prioritize stability**. If WebRTC still fails, try **Compatibility mode** or open **WAV link for VLC** in VLC. The receiver gear also shows diagnostics. |
| Play/Pause or headset buttons don't work | Turn on **Media controls** in host Settings and start playback in the PC media app first. The browser and headset must forward media actions for headset buttons to work. Tab selection depends on Windows media sessions. Two tabs in one browser can share a session. |
| The EXE won't open | Confirm you're on Windows x64 and downloaded the file from this repository's Releases page. The current executable is unsigned, so Windows may show an unknown-publisher warning. If the app exits, check `%LOCALAPPDATA%\WiFiAudioProjector\logs`. |

Use projection on a **trusted local network**. Devices that can reach the receiver link can listen while projection is on. The stream can include Windows notifications, calls, and other system audio. Avoid exposing the receiver port to the internet.

## Build from source

On Windows x64, use Node.js 22 with npm and the .NET 8 SDK. Run this from the repository root in PowerShell.

```powershell
.\project\build-portable.ps1
```

The script writes `release/WifiAudioProjector.Exe`. Pass `-NodeDirectory` or `-Dotnet` to select specific tool installations. See the [project notes](project/README.md) for release maintenance.
=======
WifiAudioProjector lets a host PC capture live system audio and project it over the local WiFi network. A phone, tablet, laptop, or other device on the same WiFi can connect using the QR code shown in the app and play the stream through whatever audio output that device is using, including Bluetooth headphones.

The goal is simple: use another device as a wireless audio receiver for your PC.

## How to use it

1. Run `WifiAudioProjector.exe`.
2. The app will open and display a receiver URL and QR code.
3. Make sure your receiver device is connected to the same WiFi network as the host PC.
4. Scan the QR code with the receiver device.
5. Open the receiver page in the device browser.
6. Tap `Start Audio` on the receiver device.
7. Audio from the host PC should begin playing on the receiver device.

> NOTE: Opening the receiver on the same machine that is hosting the stream can create an infinite feedback loop.

## Closing the app

WifiAudioProjector minimizes to the system tray when the main window is closed.

To fully exit the app:

1. Right click the tray icon.
2. Select `Quit`.

## Known issues

1. Playback may stutter if the host computer is under heavy load.
2. Audio quality is not perfect because some quality was sacrificed for lower latency.
3. Receiver playback is browser based, even though the host app is a standalone portable `.exe`.

## Notes

WifiAudioProjector is designed for local network use. The host PC and receiver device must be on the same WiFi network.

This app is not designed to be exposed to the public internet. Port forwarding the app outside your network is your choice, but it is not the intended or supported setup.

---

## Support

If you like this project, you can support me here:

[Buy me a coffee](https://buymeacoffee.com/nathanarcuri)
>>>>>>> 8b782911ee92a444152fd9ede5f593e16e53fad3
