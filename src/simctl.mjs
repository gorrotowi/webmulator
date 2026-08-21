// iOS Simulator device manager (parallel to emulator-manager.mjs).
// Everything goes through `xcrun simctl`. Screenshots must go through a temp
// file: `simctl io <udid> screenshot -` writes a literal file named "-".

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export class SimctlManager {
  constructor({ xcrun = "xcrun" } = {}) {
    this.xcrun = xcrun;
  }

  #run(args, timeoutMs = 20000) {
    return execFileP(this.xcrun, ["simctl", ...args], { timeout: timeoutMs }).then(
      (r) => r.stdout,
      (e) => {
        throw new Error(e.stderr?.trim() || e.message);
      }
    );
  }

  async available() {
    try {
      const out = await this.#run(["list", "devices", "available", "--json"]);
      const parsed = JSON.parse(out);
      const devices = [];
      for (const [runtimeKey, list] of Object.entries(parsed.devices || {})) {
        const pretty = runtimeKey
          .replace("com.apple.CoreSimulator.SimRuntime.", "")
          .replace(/-/g, " ")
          .replace(/(\d+) (\d+)/, "$1.$2");
        for (const d of list || []) {
          devices.push({
            name: d.name,
            udid: d.udid,
            state: d.state, // Booted | Shutdown
            runtimeKey,
            runtime: pretty,
          });
        }
      }
      return devices;
    } catch {
      return [];
    }
  }

  async booted() {
    const all = await this.available();
    return all.filter((d) => d.state === "Booted");
  }

  async isBooted(udid) {
    const all = await this.available();
    const dev = all.find((d) => d.udid === udid);
    return dev?.state === "Booted";
  }

  /** Boot (if needed) and wait until the SpringBoard is ready. */
  async boot(udid, timeoutMs = 240000) {
    const devs = await this.available();
    const dev = devs.find((d) => d.udid === udid);
    if (!dev) throw new Error(`Simulator ${udid} not found`);
    if (dev.state !== "Booted") {
      await this.#run(["boot", udid], 30000).catch(() => {});
    }
    // bootstatus -b blocks until boot completes
    try {
      await execFileP(this.xcrun, ["simctl", "bootstatus", udid, "-b"], { timeout: timeoutMs });
    } catch {
      // already booted / boot finished — a second check tells us
    }
    return dev;
  }

  async shutdown(udid) {
    await this.#run(["shutdown", udid], 30000).catch(() => {});
  }

  /** Capture the screen as a PNG buffer via a temp file. */
  async screenshot(udid, { display = "internal" } = {}) {
    const tmp = path.join(os.tmpdir(), `webmulator-ios-${process.pid}-${Date.now()}.png`);
    try {
      const args = ["io", udid, "screenshot", "--type=png"];
      if (display && display !== "internal") args.push("--display", display);
      args.push(tmp);
      await this.#run(args, 15000);
      const buf = await fs.readFile(tmp);
      return buf;
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
  }

  async openUrl(udid, url) {
    await this.#run(["openurl", udid, url], 15000);
  }
}
