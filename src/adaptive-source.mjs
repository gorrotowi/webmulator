// Adaptive frame source: starts with `adb screenrecord` (best quality, works
// on phones) and automatically switches to screencap+ffmpeg when the display
// cannot be recorded (secure displays such as the Android XR headset) — i.e.
// when no SPS/frames arrive within a grace period. Exposes the same
// EventEmitter interface as ScreenRecord, so the server wiring is unchanged.

import { EventEmitter } from "node:events";
import { ScreenRecord } from "./screenrecord.mjs";
import { ScreenCapSource } from "./screencap-source.mjs";

const FALLBACK_MS = 6000;

export class AdaptiveSource extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = opts;
    this.source = null;
    this.gotData = false;
    this.stopping = false;
    this.fallbackTimer = null;
  }

  get running() {
    return !!this.source?.running;
  }

  waitForSps(timeoutMs = 5000) {
    return this.source?.waitForSps(timeoutMs) ?? Promise.resolve(null);
  }

  start() {
    this.#replace(new ScreenRecord(this.opts));
    this.fallbackTimer = setTimeout(() => {
      if (this.gotData || this.stopping) return;
      this.emit("mode", "screencap");
      this.emit(
        "stderr",
        "screenrecord not capturing this display (secure display?) — switching to screencap + ffmpeg"
      );
      this.#replace(new ScreenCapSource(this.opts));
    }, FALLBACK_MS);
  }

  #replace(source) {
    if (this.source) {
      this.source.removeAllListeners();
      this.source.stop();
    }
    this.source = source;
    this.#wire(source);
    source.start();
  }

  #wire(source) {
    for (const name of [
      "frame",
      "sps",
      "params",
      "exit",
      "restart",
      "stderr",
      "error",
      "displaySize",
      "spawn",
    ]) {
      source.on(name, (...args) => this.emit(name, ...args));
    }
    source.on("frame", () => (this.gotData = true));
    source.on("sps", () => (this.gotData = true));
  }

  requestKeyframe() {
    this.source?.requestKeyframe();
  }

  stop() {
    this.stopping = true;
    if (this.fallbackTimer) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    if (this.source) {
      this.source.removeAllListeners();
      this.source.stop();
    }
    this.emit("stop");
  }
}
