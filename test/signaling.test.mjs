// End-to-end test of the relay-mode pipeline without a browser:
//
//   screenrecord (emulator) -> server NAL split -> H.264 packetizer ->
//   werift RTP sender -> (WebRTC over loopback) -> werift test peer
//
// The test peer plays the role of the browser: connects to /ws, offers an
// H.264 recvonly m-line, exchanges ICE, then verifies it receives RTP that
// decapsulates into an SPS + IDR slice — proving real frames flowed.
//
// Skipped automatically when no emulator is reachable.

import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { RTCPeerConnection, RTCRtpCodecParameters, H264RtpPayload } from "werift";
import { reassembleFuA, nalType } from "../src/h264.mjs";

import { WebmulatorServer } from "../src/server.mjs";
import { EmulatorClient } from "../src/emulator-client.mjs";
import { config } from "../src/config.mjs";

const PORT = 8099;
const WS_URL = `ws://localhost:${PORT}/ws`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const emulator = new EmulatorClient(config.grpcAddress);

async function emulatorUp() {
  try {
    await emulator.ping();
    return true;
  } catch {
    return false;
  }
}

function connectWs() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

function nextMessage(ws, predicate, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error(`timed out waiting for message`));
    }, timeoutMs);
    const onMsg = (data) => {
      const msg = JSON.parse(data.toString());
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolve(msg);
      }
    };
    ws.on("message", onMsg);
  });
}

test("relay mode: full WebRTC signaling + H.264 frames flow end-to-end", async (t) => {
  if (!(await emulatorUp())) return t.skip("no emulator gRPC endpoint");

  // screenrecord only encodes *changed* content: keep the launcher app
  // drawer animating so frames flow during the test.
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileP = promisify(execFile);
  const serial = config.adbSerial || "emulator-5558";
  const adb = (args) => execFileP(config.adbPath, ["-s", serial, ...args], { timeout: 8000 }).catch(() => {});
  await adb(["shell", "pkill", "-f", "screenrecord"]);
  await sleep(800);
  await adb(["shell", "input", "keyevent", "3"]); // HOME
  const anim = setInterval(async () => {
    await adb(["shell", "input", "swipe", "540", "2300", "540", "300", "400"]);
    await adb(["shell", "input", "swipe", "540", "300", "540", "2300", "400"]);
  }, 1700);
  t.after(() => clearInterval(anim));
  await sleep(1500);

  const server = new WebmulatorServer({
    port: PORT,
    grpcAddress: config.grpcAddress,
    mode: "relay",
    stream: { width: 360, height: 800, fps: 15, bitrate: 2_000_000 },
  });
  await server.start(PORT);
  t.after(() => server.stop());

  const ws = await connectWs();
  t.after(() => ws.close());

  // Ask the server to begin streaming (as the browser UI does).
  ws.send(JSON.stringify({ type: "start" }));

  // Wait for the server to tell us streaming started (relay mode).
  await nextMessage(ws, (m) => m.type === "start" && m.mode === "relay", 15000);

  // --- play the browser side with werift ---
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
  const rtpCount = { n: 0 };
  const fuFragments = new Map(); // rtp timestamp -> FU-A payloads (reassembly)
  let attached = false;
  const attachReceiver = () => {
    if (attached) return;
    const track = transceiver.receiver.track;
    if (!track) return;
    attached = true;
    track.onReceiveRtp.subscribe((packet) => {
      rtpCount.n++;
      const payload = packet.payload;
      try {
        const h264 = H264RtpPayload.deSerialize(payload);
        if (h264.nalUnitType === 28) {
          // FU-A: buffer fragments by RTP timestamp, reassemble at the E bit.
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
        /* not an H.264 payload */
      }
    });
  };

  pc.onIceCandidate.subscribe((candidate) => {
    ws.send(JSON.stringify({ type: "jsep", jsep: { candidate } }));
  });

  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString());
    if (msg.type === "jsep" && msg.jsep?.candidate) {
      pc.addIceCandidate(msg.jsep.candidate).catch(() => {});
    }
    if (msg.type === "jsep" && msg.jsep?.sdp) {
      pc.setRemoteDescription(msg.jsep.sdp)
        .then(attachReceiver)
        .catch(() => {});
    }
  });

  // Send the offer first — only then can ICE connect.
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  ws.send(JSON.stringify({ type: "jsep", jsep: { sdp: offer } }));

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("ICE never connected")), 15000);
    pc.iceConnectionStateChange.subscribe((state) => {
      if (state === "connected" || state === "completed") {
        clearTimeout(timer);
        resolve();
      }
    });
    pc.connectionStateChange.subscribe((state) => {
      if (state === "failed") {
        clearTimeout(timer);
        reject(new Error("peer connection failed"));
      }
    });
  });

  // Give the pipeline time to deliver frames: we need SPS(7) and a slice (1|5).
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (receivedNalTypes.has(7) && (receivedNalTypes.has(1) || receivedNalTypes.has(5))) {
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  assert.ok(rtpCount.n > 10, `expected >10 RTP packets, got ${rtpCount.n}`);
  assert.ok(receivedNalTypes.has(7), `expected SPS NAL (7), got types: ${[...receivedNalTypes]}`);
  assert.ok(
    receivedNalTypes.has(1) || receivedNalTypes.has(5),
    `expected a slice NAL (1 or 5), got types: ${[...receivedNalTypes]}`
  );

  // Clean shutdown: say bye, server should tear down.
  ws.send(JSON.stringify({ type: "bye" }));
  await new Promise((r) => setTimeout(r, 300));
});
