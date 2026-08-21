// Screen frame source: streams the guest display as Annex-B H.264 using
// `adb exec-out screenrecord`. This is the same trick scrcpy uses — the guest
// MediaCodec encoder does the work, so it works on any host OS and on
// headless emulators (no GPU/display requirements on the host).
//
// The stream has no container and no timestamps: we split NAL units, attach
// cached SPS/PPS to the next slice, and emit one "access unit" per slice.
// Frames are emitted at the encoder's pace (configurable fps).

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { splitAnnexB, nalType, parseSps, isSlice, NAL } from "./h264.mjs";

const MAX_RECORD_SECONDS = 1800; // screenrecord hard limit; we auto-restart

/** Index of the last Annex-B start code (00 00 01, allowing 00 00 00 01), or -1. */
function findLastStartCode(buf) {
  for (let i = buf.length - 3; i >= 0; i--) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) return i;
  }
  return -1;
}

export class ScreenRecord extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.adbPath
   * @param {string} opts.serial        adb serial, e.g. "emulator-5554"
   * @param {number} [opts.width=720]   stream width (guest display is scaled)
   * @param {number} [opts.height=1600]
   * @param {number} [opts.fps=30]
   * @param {number} [opts.bitrate=8000000]
   */
  constructor({ adbPath, serial, width = 720, height = 1600, fps = 30, bitrate = 8_000_000 }) {
    super();
    this.adbPath = adbPath;
    this.serial = serial;
    this.width = width;
    this.height = height;
    this.fps = fps;
    this.bitrate = bitrate;
    this.child = null;
    this.started = false;
    this.stopping = false;
    this.restartTimer = null;
    this.restartCount = 0;
    this.pending = Buffer.alloc(0);
    this.pendingParams = []; // SPS/PPS/SEI awaiting the next slice (cross-chunk)
    this.sps = null; // last SPS parsed (for SDP profile-level-id)
    this.spsNal = null; // cached SPS NAL bytes (injected before IDR frames)
    this.ppsNal = null; // cached PPS NAL bytes
    this.frameCount = 0;
    this.lastFrameAt = 0;
  }

  get running() {
    return this.started && !!this.child && this.child.exitCode === null;
  }

  /** Wait for the first SPS of the stream (used before answering SDP). */
  waitForSps(timeoutMs = 5000) {
    if (this.sps) return Promise.resolve(this.sps);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(this.sps), timeoutMs);
      this.once("sps", (sps) => {
        clearTimeout(timer);
        resolve(sps);
      });
    });
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    this._spawn();
  }

  _spawn() {
    if (this.stopping) return;
    // Note: Android 16's screenrecord dropped --fps (and some builds lack
    // --size); we pass only widely-supported options and pace RTP timestamps
    // by wall clock instead of assuming a fixed frame rate.
    const args = [
      "-s", this.serial,
      "exec-out",
      "screenrecord",
      "--output-format=h264",
      `--size=${this.width}x${this.height}`,
      `--bit-rate=${this.bitrate}`,
      `--time-limit=${MAX_RECORD_SECONDS}`,
      "-",
    ];
    const child = spawn(this.adbPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    this.pending = Buffer.alloc(0);
    this.pendingParams = [];
    this.emit("spawn", child.pid);

    child.stdout.on("data", (chunk) => this._onData(chunk));
    child.stderr.on("data", (chunk) => {
      const msg = chunk.toString().trim();
      if (msg) this.emit("stderr", msg);
    });
    child.on("error", (err) => this.emit("error", err));
    child.on("exit", (code, signal) => {
      this.emit("exit", { code, signal });
      if (!this.stopping) this._scheduleRestart();
    });
  }

  _scheduleRestart() {
    if (this.stopping || this.restartTimer) return;
    this.restartCount++;
    const delay = Math.min(500 * this.restartCount, 5000);
    this.emit("restart", { attempt: this.restartCount, delay });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this._spawn();
    }, delay);
  }

  _onData(chunk) {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const buf = this.pending;
    const lastIdx = findLastStartCode(buf);
    if (lastIdx === -1) return; // not enough data yet
    // Everything before the last start code is complete; the tail (starting
    // at the last start code) may be a truncated NAL and is kept for the
    // next chunk.
    const complete = buf.subarray(0, lastIdx);
    this.pending = buf.subarray(lastIdx);
    const nals = splitAnnexB(complete);
    this._processNals(nals);
  }

  _processNals(nals) {
    for (const nal of nals) {
      const t = nalType(nal);
      if (t === NAL.SPS || t === NAL.PPS || t === NAL.SEI) {
        this.pendingParams.push(nal);
        if (t === NAL.SPS) {
          this.spsNal = nal;
          const sps = parseSps(nal);
          if (sps) {
            this.sps = sps;
            this.emit("sps", sps);
          }
        } else if (t === NAL.PPS) {
          this.ppsNal = nal;
        }
        if (this.spsNal && this.ppsNal) {
          this.emit("params", { sps: this.spsNal, pps: this.ppsNal });
        }
        continue;
      }
      if (t === NAL.AUD) continue;
      if (isSlice(nal)) {
        const frame = { nals: [...this.pendingParams, nal], at: Date.now() };
        this.pendingParams = [];
        this.frameCount++;
        this.lastFrameAt = frame.at;
        this.emit("frame", frame);
        continue;
      }
      // unknown NAL types: drop (no AUD/SEI in slice groups)
    }
  }

  /** Force a keyframe by restarting the recording (recovers after PLI/NACK storms). */
  requestKeyframe() {
    if (!this.running) return;
    this.emit("restart", { attempt: "manual", delay: 0 });
    this.child.kill("SIGKILL");
  }

  stop() {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.child && this.child.exitCode === null) {
      this.child.kill("SIGKILL");
    }
    // Also kill the guest-side screenrecord so it doesn't linger and starve
    // the display encoder for other streams/tests.
    spawn(this.adbPath, ["-s", this.serial, "shell", "pkill", "-f", "screenrecord"], {
      stdio: "ignore",
    }).unref();
    this.started = false;
    this.emit("stop");
  }
}
