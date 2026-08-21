// Emulator process management: list AVDs, discover running emulators via adb,
// spawn headless emulators with the gRPC endpoint enabled, wait for boot.

import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export class EmulatorManager extends EventEmitter {
  constructor({ adbPath, emulatorPath, grpcPort }) {
    super();
    this.adbPath = adbPath;
    this.emulatorPath = emulatorPath;
    this.grpcPort = grpcPort;
    this.children = new Map(); // serial -> child
  }

  #runAdb(args, timeoutMs = 15000) {
    return execFileP(this.adbPath, args, { timeout: timeoutMs }).then(
      (r) => r.stdout,
      (e) => {
        if (e.code === "ETIMEDOUT") throw new Error(`adb ${args[0]} timed out`);
        throw e;
      }
    );
  }

  async listAvds() {
    try {
      const out = await execFileP(this.emulatorPath, ["-list-avds"], { timeout: 15000 });
      return out.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /** Serial numbers of running emulators (`emulator-XXXX`). */
  async listRunning() {
    try {
      const out = await this.#runAdb(["devices"]);
      return out
        .split("\n")
        .slice(1)
        .map((l) => l.trim().split(/\s+/)[0])
        .filter((s) => s && s.startsWith("emulator-") && !s.includes("netsim"));
    } catch {
      return [];
    }
  }

  /** Pick a booted emulator serial (prefers an explicit one). */
  async pickSerial(preferred = null) {
    if (preferred) return preferred;
    const running = await this.listRunning();
    for (const serial of running) {
      if (await this.isBooted(serial).catch(() => false)) return serial;
    }
    return running.length > 0 ? running[0] : null;
  }

  /**
   * Find the adb serial that runs the given AVD (queries each running
   * emulator's console). Used to pair the gRPC endpoint (which reports the
   * AVD) with the right adb device for screenrecord.
   */
  async matchSerialToAvd(avdName) {
    if (!avdName) return null;
    const running = await this.listRunning();
    for (const serial of running) {
      try {
        const out = await this.#runAdb(["-s", serial, "emu", "avd", "name"], 8000);
        const name = out.trim().split(/\r?\n/)[0];
        if (name === avdName) return serial;
      } catch {
        /* try next */
      }
    }
    return null;
  }

  /** AVD name of a running emulator (via the console), or null. */
  async avdOf(serial) {
    try {
      const out = await this.#runAdb(["-s", serial, "emu", "avd", "name"], 8000);
      return out.trim().split(/\r?\n/)[0] || null;
    } catch {
      return null;
    }
  }

  /**
   * Wake the guest display and keep it on. screenrecord fails with
   * "INVALID_LAYER_STACK" when the display has slept.
   */
  async wakeDisplay(serial) {
    await this.#runAdb(["-s", serial, "shell", "svc", "power", "stayon", "true"], 6000).catch(() => {});
    await this.#runAdb(["-s", serial, "shell", "input", "keyevent", "KEYCODE_WAKEUP"], 6000).catch(() => {});
    await this.#runAdb(["-s", serial, "shell", "wm", "dismiss-keyguard"], 6000).catch(() => {});
  }

  /**
   * Probe a range of localhost ports for open (unauthenticated) emulator
   * gRPC endpoints, matching each to its AVD name.
   * @returns {Promise<Array<{port: number, avd: string|null}>>}
   */
  async discoverGrpcPorts(from = 8554, to = from + 20, EmulatorClientClass = null) {
    const ports = [];
    for (let p = from; p <= to; p++) {
      ports.push(p);
    }
    const results = await Promise.allSettled(
      ports.map((port) => EmulatorClientClass.probe(port, 2500))
    );
    return results
      .filter((r) => r.status === "fulfilled" && r.value)
      .map((r) => r.value);
  }

  /** First free gRPC port in [from, to] not in `taken`. */
  findFreeGrpcPort(taken = [], from = 8554, to = from + 20) {
    for (let p = from; p <= to; p++) {
      if (!taken.includes(p)) return p;
    }
    throw new Error("No free gRPC port available");
  }

  async isBooted(serial) {
    try {
      const out = await this.#runAdb(["-s", serial, "shell", "getprop", "sys.boot_completed"]);
      return out.trim() === "1";
    } catch {
      return false;
    }
  }

  async findFreeConsolePort() {
    const running = await this.listRunning();
    const taken = new Set(running.map((s) => Number(s.replace("emulator-", ""))));
    for (let port = 5554; port <= 5584; port += 2) {
      if (!taken.has(port)) return port;
    }
    throw new Error("No free emulator console port in 5554..5584");
  }

  /**
   * Launch an emulator with gRPC enabled.
   * @returns {Promise<{serial: string, child: import('node:child_process').ChildProcess}>}
   */
  async start({ avd, headless = true, consolePort = null, grpcPort = this.grpcPort, extraArgs = [] }) {
    if (!avd) throw new Error("No AVD specified");
    const port = consolePort ?? (await this.findFreeConsolePort());
    const args = [
      `@${avd}`,
      "-no-snapshot",
      "-no-audio",
      "-no-boot-anim",
      "-no-metrics",
      "-port", String(port),
      "-grpc", String(grpcPort),
    ];
    if (headless) args.push("-no-window", "-gpu", "swiftshader_indirect");
    args.push(...extraArgs);

    const child = spawn(this.emulatorPath, args, { stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.on("data", (d) => {
      const line = d.toString().trim();
      if (line) this.emit("log", { serial: `emulator-${port}`, line });
    });
    child.on("exit", (code, signal) => {
      this.emit("exit", { serial: `emulator-${port}`, code, signal });
      this.children.delete(`emulator-${port}`);
    });
    const serial = `emulator-${port}`;
    this.children.set(serial, child);
    this.emit("start", { serial, avd, pid: child.pid });
    return { serial, child };
  }

  /** Wait until gRPC reports booted=true. */
  async waitForGrpc(grpcClient, timeoutMs = 240000) {
    const deadline = Date.now() + timeoutMs;
    let lastErr = null;
    while (Date.now() < deadline) {
      try {
        const status = await grpcClient.getStatus();
        if (status.booted) return status;
        lastErr = new Error("emulator not booted yet");
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw lastErr ?? new Error("Timed out waiting for emulator gRPC");
  }

  async stop(serial) {
    try {
      await this.#runAdb(["-s", serial, "emu", "kill"], 10000);
    } catch {
      /* fall through to kill */
    }
    const child = this.children.get(serial);
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
    }
    this.children.delete(serial);
  }
}
