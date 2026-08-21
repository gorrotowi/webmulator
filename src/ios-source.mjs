// iOS Simulator frame source: the simulator has no screenrecord-to-stdout, so
// we poll `xcrun simctl io <udid> screenshot` (PNG, ~5 fps) and encode batches
// with ffmpeg libx264 — identical to the Android screencap source.

import { ScreenCapSource } from "./screencap-source.mjs";
import { SimctlManager } from "./simctl.mjs";

export class IosSource extends ScreenCapSource {
  constructor({ udid, width = 540, height = 1200, fps = 8, bitrate = 2_000_000, ffmpegPath = "ffmpeg", simctl = null }) {
    super({ adbPath: "unused", serial: udid, width, height, fps, bitrate, ffmpegPath });
    this.udid = udid;
    this.simctl = simctl ?? new SimctlManager();
  }

  async _capturePng() {
    return this.simctl.screenshot(this.udid);
  }
}
