// iOS Simulator tests (skip gracefully when no Xcode / booted simulator / WDA):
//  - source: simctl screenshots -> ffmpeg -> H.264 -> WebRTC (werift peer)
//  - control: WDA tap changes the screen (screenshot diff)

import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { WebSocket } from "ws";
import { RTCPeerConnection, RTCRtpCodecParameters, H264RtpPayload } from "werift";

import { WebmulatorServer } from "../src/server.mjs";
import { SimctlManager } from "../src/simctl.mjs";
import { IosControl } from "../src/ios-client.mjs";
import { IosSource } from "../src/ios-source.mjs";
import { reassembleFuA, nalType } from "../src/h264.mjs";
import { config } from "../src/config.mjs";

const PORT = 8095;
const simctl = new SimctlManager();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function bootedSim() {
  if (os.platform() !== "darwin") return null;
  const booted = await simctl.booted().catch(() => []);
  return booted[0] ?? null;
}

test("iOS: simulator management + screenshot", async (t) => {
  const sim = await bootedSim();
  if (!sim) return t.skip("no booted iOS simulator (macOS + Xcode required)");

  const png = await simctl.screenshot(sim.udid);
  assert.ok(png.length > 1000, "screenshot is a real image");
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG magic");
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.ok(width > 300 && height > 500, `sane screenshot size ${width}x${height}`);
});

test("iOS: source streams H.264 over WebRTC (end-to-end)", async (t) => {
  const sim = await bootedSim();
  if (!sim) return t.skip("no booted iOS simulator");

  const server = new WebmulatorServer({
    port: PORT,
    grpcAddress: config.grpcAddress,
    mode: "relay",
    stream: { width: 360, height: 800, fps: 8, bitrate: 2_000_000 },
  });
  await server.start(PORT);
  t.after(() => server.stop());

  const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
  await new Promise((r) => ws.on("open", r));
  t.after(() => ws.close());
  ws.send(JSON.stringify({ type: "config", serial: sim.udid }));
  ws.send(JSON.stringify({ type: "start" }));

  const pc = new RTCPeerConnection({
    iceServers: [],
    codecs: {
      audio: [],
      video: [
        new RTCRtpCodecParameters({
          mimeType: "video/H264",
          clockRate: 90000,
          parameters: "packetization-mode=1;level-asymmetry-allowed=1",
          direction: "recvonly",
        }),
      ],
    },
  });
  const transceiver = pc.addTransceiver("video", { direction: "recvonly" });
  t.after(() => pc.close());

  const receivedNalTypes = new Set();
  const fuFragments = new Map();
  let attached = false;
  const attachReceiver = () => {
    if (attached) return;
    const track = transceiver.receiver.track;
    if (!track) return;
    attached = true;
    track.onReceiveRtp.subscribe((packet) => {
      const payload = packet.payload;
      try {
        const h264 = H264RtpPayload.deSerialize(payload);
        if (h264.nalUnitType === 28) {
          const ts = packet.header.timestamp;
          let entry = fuFragments.get(ts) ?? { payloads: [] };
          entry.payloads.push(payload);
          if (payload[1] & 0x40) {
            const nal = reassembleFuA(entry.payloads);
            if (nal) receivedNalTypes.add(nalType(nal));
            fuFragments.delete(ts);
          } else {
            fuFragments.set(ts, entry);
          }
          return;
        }
        if (h264.nalUnitType <= 31 && ![0, 24, 25, 26, 27, 29].includes(h264.nalUnitType)) {
          receivedNalTypes.add(h264.nalUnitType);
        }
      } catch {
        /* ignore */
      }
    });
  };
  pc.onIceCandidate.subscribe((candidate) => ws.send(JSON.stringify({ type: "jsep", jsep: { candidate } })));
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString());
    if (msg.type === "jsep" && msg.jsep?.candidate) pc.addIceCandidate(msg.jsep.candidate).catch(() => {});
    if (msg.type === "jsep" && msg.jsep?.sdp) {
      pc.setRemoteDescription(msg.jsep.sdp).then(attachReceiver).catch(() => {});
    }
  });
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  ws.send(JSON.stringify({ type: "jsep", jsep: { sdp: offer } }));

  // Wait for SPS + a slice (keyframes may arrive FU-A fragmented).
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (receivedNalTypes.has(7) && (receivedNalTypes.has(1) || receivedNalTypes.has(5))) break;
    await sleep(500);
  }
  assert.ok(receivedNalTypes.has(7), `SPS received, got: ${[...receivedNalTypes]}`);
  assert.ok(
    receivedNalTypes.has(1) || receivedNalTypes.has(5),
    `slice NAL received, got: ${[...receivedNalTypes]}`
  );
});

test("iOS: WDA control plane (tap changes the screen)", async (t) => {
  const sim = await bootedSim();
  if (!sim) return t.skip("no booted iOS simulator");
  const info = await IosControl.probe(8100);
  if (!info) return t.skip("WebDriverAgent not running (run scripts/setup-wda.sh)");

  const ios = new IosControl({ udid: sim.udid, port: 8100 });
  const session = await ios.session();
  assert.ok(session, "WDA session created");
  assert.ok(ios.scale > 1, `WDA reports pixel scale (${ios.scale})`);

  // Deterministic: go HOME first, then tap the 2nd dock icon (Safari).
  await ios.pressButton("home");
  await sleep(1200);
  const before = await simctl.screenshot(sim.udid);

  const scale = ios.scale;
  await ios.tap(Math.round(150 * scale), Math.round(800 * scale)); // x=150pt, y=800pt
  await sleep(3000); // app launch animation
  const after = await simctl.screenshot(sim.udid);
  const changed = !before.equals(after);
  assert.equal(changed, true, "screen changed after WDA tap (home -> app)");
});
