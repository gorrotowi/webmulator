// WebRTC sender used in "relay" mode. This process is the peer that sends
// emulator frames (H.264) to the browser over WebRTC, while gRPC handles the
// control plane. Uses `werift` (pure-JS WebRTC — no native build needed).
//
// Negotiation flow:
//   browser --offer--> server --answer--> browser
//   ICE candidates trickle both ways over the signaling WebSocket.

import { EventEmitter } from "node:events";
import {
  RTCPeerConnection,
  RTCRtpCodecParameters,
  RtpHeader,
  RtpPacket,
} from "werift";
import { H264Packetizer, DEFAULT_PROFILE_LEVEL_ID } from "./h264.mjs";

const CLOCK_RATE = 90000;

export class WebrtcSender extends EventEmitter {
  /**
   * @param {object} opts
   * @param {number} [opts.fps=30]      frames per second (RTP timestamp pacing)
   * @param {number} [opts.maxPacketSize=1200]
   */
  constructor({ fps = 30, maxPacketSize = 1200 } = {}) {
    super();
    this.fps = fps;
    this.pc = new RTCPeerConnection({
      iceServers: [],
      codecs: {
        audio: [],
        video: [
          new RTCRtpCodecParameters({
            mimeType: "video/H264",
            clockRate: CLOCK_RATE,
            rtcpFeedback: [
              { type: "nack" },
              { type: "nack", parameter: "pli" },
              { type: "ccm", parameter: "fir" },
              { type: "goog-remb" },
            ],
            parameters: `packetization-mode=1;profile-level-id=${DEFAULT_PROFILE_LEVEL_ID};level-asymmetry-allowed=1`,
            direction: "sendonly",
          }),
        ],
      },
    });
    this.transceiver = this.pc.addTransceiver("video", { direction: "sendonly" });
    this.packetizer = new H264Packetizer({ maxPacketSize });

    this.seq = (Math.random() * 0xffff) | 0;
    this.timestamp = (Math.random() * 0xffffffff) >>> 0;
    this.lastFrameMs = 0;

    this.connected = false;
    this.pendingPackets = [];
    this.started = false;
    this.frameCount = 0;

    this.pc.onIceCandidate.subscribe((candidate) => {
      this.emit("candidate", candidate);
    });
    this.dtls = this.transceiver.dtlsTransport;
    this.dtls.onStateChange.subscribe((state) => {
      this.emit("dtlsState", state);
      if (state === "connected") {
        this.connected = true;
        this.#flush();
      } else if (state === "failed" || state === "closed") {
        this.connected = false;
      }
    });
    this.pc.iceConnectionStateChange.subscribe((state) => {
      this.emit("iceState", state);
      if (state === "connected" || state === "completed") {
        // DTLS may still be handshaking; retry the flush until it is up.
        this.#retryFlush();
      } else if (state === "failed" || state === "disconnected" || state === "closed") {
        this.connected = false;
      }
    });
    this.pc.connectionStateChange.subscribe((state) => {
      this.emit("connectionState", state);
    });
    this.transceiver.sender.onPictureLossIndication.subscribe(() => {
      this.emit("pli");
    });
  }

  /** @returns {{ mode: 'relay' } & any} diagnostics */
  diagnostics() {
    return {
      mode: "relay",
      seq: this.seq,
      timestamp: this.timestamp,
      frameCount: this.frameCount,
      framesQueued: this.pendingPackets.length,
      connected: this.connected,
      dtlsState: this.dtls?.state,
      iceState: this.pc.iceConnectionState,
      connectionState: this.pc.connectionState,
      codec: this.transceiver.codecs[0]?.name ?? null,
      payloadType: this.transceiver.codecs[0]?.payloadType ?? null,
    };
  }

  /**
   * Handle a browser offer.
   * @param {object} offer RTCSessionDescriptionInit
   * @param {string|null} profileLevelId actual stream profile (from SPS), if known
   */
  async handleOffer(offer, profileLevelId = null) {
    await this.pc.setRemoteDescription({ type: "offer", sdp: offer.sdp ?? offer });
    const codec = this.transceiver.codecs.find(
      (c) => c.mimeType.toLowerCase() === "video/h264"
    );
    if (!codec) {
      throw new Error("Browser did not offer H.264 — cannot send emulator stream.");
    }
    // Advertise the real stream profile in the answer so the decoder accepts it.
    codec.parameters =
      `packetization-mode=1;profile-level-id=${profileLevelId ?? DEFAULT_PROFILE_LEVEL_ID}` +
      ";level-asymmetry-allowed=1";
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    this.started = true;
    return answer;
  }

  addCandidate(candidate) {
    this.pc.addIceCandidate(candidate).catch(() => {});
  }

  /** Send one access unit (frame) over RTP. Timestamps advance by the frame's
   *  capture time (`frame.at`), so bursty sources (screencap batches) still
   *  produce smooth playback timestamps. */
  sendFrame(frame) {
    if (!this.started) return;
    this.frameCount++;
    const now = Date.now();
    const ref = frame.at || now;
    const dtMs = this.lastFrameMs ? ref - this.lastFrameMs : 1000 / this.fps;
    this.lastFrameMs = ref;
    this.timestamp = (this.timestamp + Math.max(0, Math.round(dtMs * (CLOCK_RATE / 1000)))) >>> 0;
    const packets = this.packetizer.packetizeAccessUnit(frame.nals);
    for (const { payload, marker } of packets) {
      const rtp = new RtpPacket(
        new RtpHeader({
          payloadType: 96,
          sequenceNumber: this.seq,
          timestamp: this.timestamp,
          ssrc: 1,
          marker,
        }),
        payload
      );
      this.seq = (this.seq + 1) & 0xffff;
      if (this.connected) {
        this.transceiver.sender.sendRtp(rtp).catch((err) => this.emit("rtpError", err));
      } else {
        this.pendingPackets.push(rtp);
      }
    }
  }

  #flush() {
    if (!this.connected || this.pendingPackets.length === 0) return;
    const pending = this.pendingPackets;
    this.pendingPackets = [];
    for (const rtp of pending) {
      this.transceiver.sender.sendRtp(rtp).catch((err) => this.emit("rtpError", err));
    }
  }

  /** Keep trying to flush until DTLS is ready (sendRtp drops silently otherwise). */
  #retryFlush(attempt = 0) {
    if (this.dtls.state === "connected") {
      this.connected = true;
      this.#flush();
      return;
    }
    if (attempt > 50 || !this.started) return;
    setTimeout(() => this.#retryFlush(attempt + 1), 100);
  }

  async close() {
    this.started = false;
    this.pendingPackets = [];
    try {
      await this.pc.close();
    } catch {}
  }
}
