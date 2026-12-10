# Project notes

See the [main README](../README.md) for the portable download, current controls, setup, and troubleshooting.

## Release maintenance

- [ ] Update and audit production npm and NuGet dependencies, including the bundled Node.js, .NET, and native WebRTC runtimes. Retest WebRTC, PCM, and WAV after upgrades.
- [ ] Add receiver pairing across audio paths, protect signaling and fallback streams on untrusted networks, rate-limit connections and negotiation, and restrict the listener to the intended LAN interface.
- [ ] Keep desktop controls on loopback and receiver media controls off by default. Document that active projection captures Windows playback audio, including calls and notifications.
- [ ] Sign the portable EXE, publish its SHA-256 checksum, and verify extracted runtime integrity before reuse. Check release contents and repository history for private logs, backups, and credentials.
