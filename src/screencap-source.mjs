// Frame source for displays that `screenrecord` cannot capture (e.g. the
// Android XR headset marks its display FLAG_SECURE). We poll
// `adb exec-out screencap -p` (PNG frames) and encode batches with ffmpeg
// (libx264) into Annex-B H.264 — the same stream shape ScreenRecord emits,
// so the WebRTC sender never knows the difference.
//
// ffmpeg's `image2pipe` demuxer only flushes at EOF, so we batch: PNGs are
// written to a temp file and encoded per batch (burst of frames). Frames are
// stamped with their *capture* time so RTP timestamps stay smooth.

import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  splitAnnexB,
  nalType,
  parseSps,
  isSlice,
  NAL,
  parsePngSize,
} from "./h264.mjs";

const execFileP = promisify(execFile);

export class ScreenCapSource extends EventEmitter {
  constructor({ adbPath, serial, width = 540, height = 1200, fps = 8, bitrate = 2_000_000, ffmpegPath = "ffmpeg" }) {
    super();
    this.adbPath = adbPath;
    this.serial = serial;
    this.width = width;
    this.height = height;
    this.fps = Math.min(fps || 8, 15);
    this.bitrate = bitrate;
    this.ffmpegPath = ffmpegPath;

    this.started = false;
    this.stopping = false;
    this.captureTimer = null;
    this.flushTimer = null;
    this.flushing = false;
    this.pendingPngs = [];

    this.pendingParams = []; // SPS/PPS awaiting the next slice
    this.sps = null;
    this.spsNal = null;
    this.ppsNal = null;
    this.frameCount = 0;
    this.lastFrameAt = 0;
    this.displayWidth = null;
    this.displayHeight = null;
  }

  get running() {
    return this.started && !this.stopping;
  }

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
    const interval = Math.max(180, Math.round(1000 / this.fps));
    this.captureTimer = setInterval(() => this._capture(), interval);
    this.flushTimer = setInterval(() => this._flush(), Math.max(600, interval * 4));
  }

  async _capture() {
    if (this.stopping) return;
    let png = null;
    try {
      png = await this._capturePng();
    } catch {
      /* capture hiccup — skip this frame */
    }
    if (!png || png.length < 8) return;
    if (!this.displayWidth) {
      const size = parsePngSize(png);
      if (size) {
        this.displayWidth = size.width;
        this.displayHeight = size.height;
        this.emit("displaySize", size);
      }
    }
    // cap the batch so a slow ffmpeg run never grows unbounded
    if (this.pendingPngs.length < 12) {
      this.pendingPngs.push({ data: png, at: Date.now() });
    }
  }

  /** Capture one PNG frame (override for other sources, e.g. iOS simctl). */
  async _capturePng() {
    const { stdout } = await execFileP(
      this.adbPath,
      ["-s", this.serial, "exec-out", "screencap", "-p"],
      { timeout: 6000, maxBuffer: 64 * 1024 * 1024, encoding: "buffer" } // binary! utf8 would mangle the PNG
    );
    return stdout;
  }

  async _flush() {
    if (this.flushing || this.stopping) return;
    const batch = this.pendingPngs;
    if (batch.length === 0) return;
    this.pendingPngs = [];
    this.flushing = true;
    try {
      const tmp = path.join(os.tmpdir(), `webmulator-${process.pid}-${Date.now()}.png`);
      await fs.writeFile(tmp, Buffer.concat(batch.map((b) => b.data)));
      const args = [
        "-hide_banner", "-loglevel", "error",
        "-f", "image2pipe", "-c:v", "png", "-framerate", String(this.fps), "-i", tmp,
        "-vf", `scale=${this.width}:-2`,
        "-c:v", "libx264", "-preset", "ultrafast",
        "-b:v", String(this.bitrate), "-g", "30", "-pix_fmt", "yuv420p",
        "-f", "h264", "-",
      ];
      const { stdout } = await execFileP(this.ffmpegPath, args, {
        timeout: 8000,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "buffer",
      });
      await fs.unlink(tmp).catch(() => {});
      this._processNals(splitAnnexB(stdout), batch);
    } catch (err) {
      this.emit("stderr", `ffmpeg encode failed: ${err.message.slice(0, 120)}`);
    } finally {
      this.flushing = false;
    }
  }

  _processNals(nals, batch) {
    let at = batch?.[0]?.at ?? Date.now();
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
        const frame = { nals: [...this.pendingParams, nal], at };
        this.pendingParams = [];
        this.frameCount++;
        this.lastFrameAt = at;
        at += 1000 / this.fps; // spread batch frames across their capture cadence
        this.emit("frame", frame);
        continue;
      }
    }
  }

  requestKeyframe() {
    // The next flush is a fresh batch (new SPS/PPS/IDR from ffmpeg).
    this.pendingPngs = [];
  }

  stop() {
    this.stopping = true;
    if (this.captureTimer) {
      clearInterval(this.captureTimer);
      this.captureTimer = null;
    }
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingPngs = [];
    this.started = false;
    this.emit("stop");
  }
}
