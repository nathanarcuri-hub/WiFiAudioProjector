import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import wrtc from "@roamhq/wrtc";
import { NodeAudioSender } from "../dist/webrtc/nodeAudioSender.js";

async function checkStereoFrames() {
  const sender = new NodeAudioSender({
    sampleRate: 48000,
    channels: 2,
    bitsPerSample: 16,
    frameDurationMs: 10
  });
  const receiver = new wrtc.RTCPeerConnection();
  let sink;
  let feed;
  let receivedStereoSignal = false;
  let connectionNotifications = 0;
  let isConnected;

  try {
    receiver.ontrack = ({ track }) => {
      sink = new wrtc.nonstandard.RTCAudioSink(track);
      sink.ondata = ({ channelCount, samples }) => {
        if (channelCount !== 2) return;
        for (let index = 0; index + 1 < samples.length; index += 2) {
          if (Math.abs(samples[index] - samples[index + 1]) > 100) receivedStereoSignal = true;
        }
      };
    };
    receiver.addTransceiver("audio", { direction: "recvonly" });
    const offer = await receiver.createOffer();
    offer.sdp = offer.sdp.replace(/a=fmtp:(\d+) minptime=10;useinbandfec=1/,
      "$&;stereo=1;sprop-stereo=1");
    // Older browser receivers advertised this 10 ms ceiling.
    offer.sdp = offer.sdp.replace(/(m=audio .*\r\n)/, "$1a=ptime:10\r\na=maxptime:10\r\n");
    await receiver.setLocalDescription(offer);
    for (let index = 0; index < 50 && receiver.iceGatheringState !== "complete"; index++) await delay(100);
    assert.equal(receiver.iceGatheringState, "complete");
    assert.match(receiver.localDescription.sdp, /^a=maxptime:10\r?$/m);
    const answer = await sender.createAnswer(receiver.localDescription, undefined, (checkConnection) => {
      connectionNotifications++;
      isConnected = checkConnection;
    });
    assert.equal(sender.connectedReceivers, 0, "Negotiating peers should not count as listeners.");
    assert.equal(connectionNotifications, 0);
    assert.match(answer.sdp, /^a=maxptime:20\r?$/m);
    assert.match(answer.sdp, /^a=ptime:10\r?$/m);
    await receiver.setRemoteDescription(answer);

    // CaptureBridge receives short frames in a larger slab allocated by Node.
    const slab = Buffer.alloc(8192);
    const frame = slab.subarray(512, 2432);
    let sample = 0;
    feed = setInterval(() => {
      for (let frameIndex = 0; frameIndex < 480; frameIndex++, sample++) {
        frame.writeInt16LE(Math.round(1500 * Math.sin(sample * 2 * Math.PI * 440 / 48000)), frameIndex * 4);
        frame.writeInt16LE(Math.round(1500 * Math.sin(sample * 2 * Math.PI * 660 / 48000)), frameIndex * 4 + 2);
      }
      sender.pushFrame(frame);
    }, 10);

    for (let index = 0; index < 50 && !receivedStereoSignal; index++) await delay(100);
    assert.equal(receiver.connectionState, "connected");
    assert.equal(sender.connectedReceivers, 1);
    assert.equal(connectionNotifications, 1);
    assert.equal(isConnected(), true);
    assert(receivedStereoSignal, "The receiver should decode two distinct channels from sliced PCM frames.");
  } finally {
    clearInterval(feed);
    sink?.stop();
    receiver.close();
    sender.close();
    assert.equal(sender.connectedReceivers, 0);
    if (isConnected) assert.equal(isConnected(), false);
  }
}

try {
  await checkStereoFrames();
  console.log("WebRTC decoded stereo audio from pooled capture frames.");
  process.exit(0);
} catch (error) {
  console.error(error);
  process.exit(1);
}
