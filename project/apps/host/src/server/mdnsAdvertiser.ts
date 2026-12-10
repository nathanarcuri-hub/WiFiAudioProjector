import { Bonjour } from "bonjour-service";
import type { StreamSession } from "@wifi-audio-projector/protocol";

export class MdnsAdvertiser {
  private readonly bonjour: Bonjour;
  private service?: ReturnType<Bonjour["publish"]>;

  constructor(onError?: (error: unknown) => void) {
    this.bonjour = new Bonjour(undefined, onError);
  }

  start(port: number, session: StreamSession, hostname?: string): void {
    this.service = this.bonjour.publish({
      name: hostname ? `${session.hostName} ${hostname.slice(0, -6)}` : session.hostName,
      type: 'wifiaudio',
      protocol: 'tcp',
      port,
      host: hostname,
      disableIPv6: Boolean(hostname),
      txt: {
        codec: session.codec,
        rate: String(session.sampleRate),
        channels: String(session.channels),
        bits: String(session.bitsPerSample)
      }
    });
  }

  stop(): void {
    this.service?.stop?.();
    this.bonjour.destroy?.();
  }
}
