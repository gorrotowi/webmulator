// WebMulator server.
//
//  - Serves the web app (public/)
//  - REST control API (status, AVD management, screenshots)
//  - WebSocket signaling hub at /ws
//  - Two streaming modes:
//      relay : this process is the WebRTC sender (werift). Frames come from
//              `adb exec-out screenrecord` (guest MediaCodec H.264). Input and
//              status go over the emulator's gRPC EmulatorController.
//      native: the browser peers directly with the emulator's built-in Rtc
//              gRPC service (Linux emulator builds); this server only relays
//              JSEP signaling + forwards input over gRPC.

import express from "express";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

import { config } from "./config.mjs";
import { EmulatorClient } from "./emulator-client.mjs";
import { EmulatorManager } from "./emulator-manager.mjs";
import { SimctlManager } from "./simctl.mjs";
import { IosSource } from "./ios-source.mjs";
import { IosControl } from "./ios-client.mjs";
import { WebrtcSender } from "./webrtc-sender.mjs";
import { AdaptiveSource } from "./adaptive-source.mjs";
import { nalType } from "./h264.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "..", "public");

/** Extract the AVD name from EmulatorStatus.guestConfig.avdDetails. */
function avdNameFromStatus(status) {
  const details = status?.guestConfig?.["avdDetails"] ?? "";
  const m = details.match(/AvdId:\s*([^\s\n]+)/) ?? details.match(/Name:\s*([^\s\n]+)/);
  return m ? m[1] : null;
}

export class WebmulatorServer {
  constructor(opts = {}) {
    this.opts = { ...config, ...opts };
    this.emulator = new EmulatorClient(this.opts.grpcAddress); // default (native-mode probe / fallback)
    this.manager = new EmulatorManager({
      adbPath: this.opts.adbPath,
      emulatorPath: this.opts.emulatorPath,
      grpcPort: this.opts.grpcPort,
    });
    this.iosManager = new SimctlManager();

    // Registry: serial -> gRPC port / client. Populated by probing localhost
    // ports for reachable, unauthenticated emulator gRPC endpoints and by
    // emulators we launch ourselves (each gets its own port).
    this.clientByPort = new Map(); // port -> EmulatorClient
    this.grpcForSerial = new Map(); // serial -> port
    this.managedSerial = new Set(); // serials launched by this server
    this.registryAt = 0;

    // iOS simulators (macOS only, via simctl)
    this.iosDevices = [];
    this.iosByUdid = new Map();
    this.iosByName = new Map();
    this.iosWdaPort = new Map(); // udid -> WDA port (when reachable)

    this.mode = this.opts.mode; // resolved later
    this.session = {
      serial: this.opts.adbSerial,
      stream: { ...this.opts.stream },
      display: null,
      status: null,
      lastStatusAt: 0,
    };
    this.conns = new Map(); // ws -> state
    this.lastSender = null;
    this.logBuffer = [];
    this.started = false;
  }

  // ---------------- helpers ----------------

  log(kind, line) {
    const entry = { kind, line, at: new Date().toISOString() };
    this.logBuffer.push(entry);
    if (this.logBuffer.length > 300) this.logBuffer.shift();
    const payload = JSON.stringify({ type: "log", ...entry });
    for (const ws of this.conns.keys()) {
      if (ws.readyState === ws.OPEN) ws.send(payload);
    }
    // eslint-disable-next-line no-console
    console.log(`[${entry.at}] ${kind}: ${line}`);
  }

  send(ws, msg) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  /** Cached EmulatorClient for a port. */
  #client(port) {
    let client = this.clientByPort.get(port);
    if (!client) {
      client = new EmulatorClient(`localhost:${port}`);
      this.clientByPort.set(port, client);
    }
    return client;
  }

  /**
   * Discover serial -> gRPC port mappings: probe localhost ports for open
   * endpoints, then match each to a running emulator by AVD name.
   */
  async #refreshIos(force = false) {
    const now = Date.now();
    if (!force && now - this.iosRegistryAt < 15000) return;
    this.iosRegistryAt = now;
    const devices = await this.iosManager.available().catch(() => []);
    // Curate: all booted devices + newest-runtime phones/iPads (deduped by
    // name), so the selector doesn't drown in Xcode's 60+ templates.
    const booted = devices.filter((d) => d.state === "Booted");
    const stopped = devices.filter((d) => d.state !== "Booted");
    const rank = (d) => {
      const m = (d.runtimeKey || "").match(/iOS-(\d+)-(\d+)/);
      return m ? Number(m[1]) * 100 + Number(m[2]) : 0;
    };
    stopped.sort((a, b) => rank(b) - rank(a));
    const curated = [];
    const seen = new Set();
    for (const d of booted) {
      curated.push(d);
      seen.add(d.name);
    }
    for (const d of stopped) {
      if (seen.has(d.name)) continue;
      if (/watch|vision/i.test(d.name)) continue; // different interaction models
      curated.push(d);
      seen.add(d.name);
      if (curated.length >= 16) break;
    }
    this.iosDevices = curated;
    this.iosByUdid = new Map(curated.map((d) => [d.udid, d]));
    this.iosByName = new Map(curated.map((d) => [d.name, d]));
    // Probe WebDriverAgent on each booted simulator (default port 8100).
    const probes = await Promise.all(
      curated.filter((d) => d.state === "Booted").map(async (d) => {
        const info = await IosControl.probe(this.opts.wdaPort ?? 8100);
        return [d.udid, info ? (this.opts.wdaPort ?? 8100) : null];
      })
    );
    this.iosWdaPort = new Map(probes);
  }

  isIos(serial) {
    return !!this.iosByUdid.get(serial);
  }
  async #refreshRegistry(force = false) {
    const now = Date.now();
    if (!force && now - this.registryAt < 15000) return;
    this.registryAt = now;
    await this.#refreshIos(force).catch(() => {});
    const running = await this.manager.listRunning().catch(() => []);
    if (running.length === 0) return;

    const serials = new Map(); // serial -> avd name
    await Promise.all(
      running.map(async (serial) => {
        const avd = await this.manager.avdOf(serial).catch(() => null);
        if (avd) serials.set(serial, avd);
      })
    );

    const discovered = await this.manager.discoverGrpcPorts(
      this.opts.grpcPort,
      this.opts.grpcPort + 20,
      EmulatorClient
    );
    for (const { port, avd } of discovered) {
      if (!avd) continue;
      for (const [serial, serialAvd] of serials) {
        if (serialAvd === avd) {
          this.grpcForSerial.set(serial, port);
          break;
        }
      }
    }
    // Managed emulators are always known.
    for (const serial of this.managedSerial) {
      if (!this.grpcForSerial.has(serial)) {
        this.grpcForSerial.set(serial, this.opts.grpcPort);
      }
    }
  }

  /**
   * Resolve the active client for a serial.
   * @returns {{client: EmulatorClient|IosControl, port: number} | null}
   */
  async #clientForSerial(serial) {
    if (!serial) return null;
    await this.#refreshRegistry().catch(() => {});
    if (this.isIos(serial)) {
      const port = this.iosWdaPort.get(serial);
      if (!port) return null;
      return { client: new IosControl({ udid: serial, port }), port };
    }
    const port = this.grpcForSerial.get(serial);
    if (!port) return null;
    return { client: this.#client(port), port };
  }

  /** Active client for the session's serial, or the default emulator. */
  async #activeClient() {
    const resolved = await this.#clientForSerial(this.session.serial);
    if (resolved) return resolved;
    return { client: this.emulator, port: this.opts.grpcPort };
  }

  async refreshStatus() {
    const { client, port } = await this.#activeClient();
    let status = null;
    let display = this.session.display;
    try {
      status = await client.getStatus();
      const details = status.guestConfig?.["avdDetails"] ?? "";
      const w = Number((details.match(/hw\.lcd\.width:\s*(\d+)/) || [])[1]);
      const h = Number((details.match(/hw\.lcd\.height:\s*(\d+)/) || [])[1]);
      if (w && h) display = { width: w, height: h };
    } catch {
      status = null;
    }
    this.session.status = status;
    this.session.grpcPort = port;
    if (display) this.session.display = display;
    this.session.lastStatusAt = Date.now();

    // Pair the gRPC endpoint (which reports the AVD) with the right adb
    // serial, unless one was set explicitly.
    if (!this.session.serial && status) {
      const avdName = avdNameFromStatus(status);
      this.session.serial = (await this.manager.matchSerialToAvd(avdName).catch(() => null)) ??
        (await this.manager.pickSerial().catch(() => null));
      if (this.session.serial) this.log("serial", `using ${this.session.serial} for screenrecord`);
    }
    return status;
  }

  async resolveMode() {
    if (this.mode !== "auto") return this.mode;
    let native = false;
    try {
      native = await this.emulator.hasNativeWebRtc();
    } catch {
      native = false;
    }
    this.mode = native ? "native" : "relay";
    this.log("mode", `resolved streaming mode: ${this.mode}`);
    return this.mode;
  }

  // ---------------- HTTP ----------------

  #http() {
    const app = express();
    app.use(express.json());
    app.use(express.static(PUBLIC_DIR));

    app.get("/api/status", async (_req, res) => {
      await this.#refreshRegistry().catch(() => {});
      await this.refreshStatus().catch(() => {});
      const avds = await this.manager.listAvds().catch(() => []);
      const running = await this.manager.listRunning().catch(() => []);
      let serial = this.session.serial ?? (await this.manager.pickSerial().catch(() => null));
      if (serial) this.session.serial = serial;
      let booted = false;
      if (serial) booted = await this.manager.isBooted(serial).catch(() => false);

      // Per-emulator detail for the selector: which have an open gRPC endpoint.
      const emulators = await Promise.all(
        running.map(async (s) => ({
          serial: s,
          avd: await this.manager.avdOf(s).catch(() => null),
          booted: await this.manager.isBooted(s).catch(() => false),
          grpcPort: this.grpcForSerial.get(s) ?? null,
          managed: this.managedSerial.has(s),
          active: s === this.session.serial,
        }))
      );

      // Unified device list: running emulators + AVDs that are not running
      // (those can be launched straight from the selector).
      const runningAvds = new Set(emulators.map((e) => e.avd).filter(Boolean));
      const devices = [
        ...emulators.map((e) => ({ kind: "running", ...e })),
        ...avds
          .filter((avd) => !runningAvds.has(avd))
          .map((avd) => ({
            kind: "stopped",
            avd,
            serial: null,
            booted: false,
            grpcPort: null,
            managed: false,
            active: false,
          })),
        // iOS simulators (macOS only)
        ...this.iosDevices.map((d) => ({
          kind: d.state === "Booted" ? "running" : "stopped",
          platform: "ios",
          serial: d.udid,
          avd: d.name,
          booted: d.state === "Booted",
          grpcPort: this.iosWdaPort.get(d.udid) ?? null, // WDA control port
          managed: false,
          active: d.udid === this.session.serial,
        })),
      ];

      res.json({
        grpcUp: !!this.session.status,
        grpcPort: this.session.grpcPort ?? this.opts.grpcPort,
        booted,
        mode: this.mode,
        avds,
        running,
        serial,
        emulators,
        devices,
        iosDevices: this.iosDevices,
        display: this.session.display,
        stream: this.session.stream,
        emulatorStatus: this.session.status,
        sender: this.lastSender?.diagnostics?.() ?? null,
        logTail: this.logBuffer.slice(-30),
      });
    });

    app.get("/api/avds", async (_req, res) => {
      res.json({ avds: await this.manager.listAvds().catch(() => []) });
    });

    app.post("/api/emulator/start", async (req, res) => {
      try {
        const { avd, headless = true, consolePort = null, grpcPort = null, extraArgs = [] } = req.body ?? {};
        const name = avd || this.opts.avd;
        await this.#refreshRegistry(true).catch(() => {});

        // iOS simulators boot via simctl, not the emulator binary.
        const iosDev = name ? this.iosByName.get(name) : null;
        if (iosDev) {
          const udid = iosDev.udid;
          if (iosDev.state === "Booted") throw new Error(`${name} is already booted (${udid})`);
          this.session.serial = udid;
          res.json({ ok: true, serial: udid, avd: name, platform: "ios" });
          (async () => {
            try {
              await this.iosManager.boot(udid);
              this.log("ios", `booted: ${name} (${udid})`);
            } catch (err) {
              this.log("ios", `boot failed: ${err.message}`);
            }
          })();
          return;
        }

        if (!name) {
          const avds = await this.manager.listAvds();
          if (avds.length === 0) throw new Error("No AVD available");
          this.log("emulator", `no AVD chosen, using ${avds[0]}`);
        }
        const target = name || (await this.manager.listAvds())[0];
        // Reject launching an AVD that is already running (its console port
        // would be taken and the emulator refuses a second instance).
        const running = await this.manager.listRunning().catch(() => []);
        for (const serial of running) {
          const avd = await this.manager.avdOf(serial).catch(() => null);
          if (avd === target) {
            throw new Error(`${target} is already running as ${serial}`);
          }
        }
        // Each WebMulator-managed emulator gets its own gRPC port so several
        // can run at once and be selected independently.
        const taken = [...this.grpcForSerial.values()];
        const assignedGrpc = grpcPort || this.manager.findFreeGrpcPort(taken, this.opts.grpcPort);
        const { serial } = await this.manager.start({
          avd: target,
          headless,
          consolePort,
          grpcPort: assignedGrpc,
          extraArgs,
        });
        this.managedSerial.add(serial);
        this.grpcForSerial.set(serial, assignedGrpc);
        this.session.serial = serial;
        res.json({ ok: true, serial, avd: target, grpcPort: assignedGrpc });
        // Wait for boot in the background and log progress.
        (async () => {
          try {
            const status = await this.manager.waitForGrpc(this.#client(assignedGrpc), 240000);
            this.session.status = status;
            this.log("emulator", `booted: ${serial} (${target}, grpc :${assignedGrpc})`);
            await this.resolveMode();
          } catch (err) {
            this.log("emulator", `boot wait failed: ${err.message}`);
          }
        })();
      } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
      }
    });

    app.post("/api/emulator/stop", async (req, res) => {
      try {
        const serial = req.body?.serial || this.session.serial;
        if (!serial) throw new Error("No active emulator");
        if (this.isIos(serial)) {
          await this.iosManager.shutdown(serial);
        } else {
          await this.manager.stop(serial);
        }
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
      }
    });

    app.get("/api/screenshot", async (_req, res) => {
      try {
        const serial = this.session.serial;
        if (serial && this.isIos(serial)) {
          const png = await this.iosManager.screenshot(serial);
          res.type("png").send(png);
          return;
        }
        const img = await this.emulator.screenshot({ display: 0 });
        res.type("png").send(img.image);
      } catch (err) {
        res.status(502).json({ ok: false, error: err.message });
      }
    });

    return app;
  }

  // ---------------- WebSocket ----------------

  #ws() {
    const wss = new WebSocketServer({ noServer: true });

    wss.on("connection", (ws) => {
      const state = {
        mode: null,
        sender: null,
        source: null,
        rtcGuid: null,
        rtcStream: null,
        serial: this.session.serial,
        client: null,
        queue: Promise.resolve(),
        stream: { ...this.session.stream },
        display: this.session.display,
        closed: false,
        lastTouchAt: 0,
        lastMouseAt: 0,
      };
      this.conns.set(ws, state);
      this.log("ws", `client connected (${this.conns.size} active)`);
      this.send(ws, { type: "hello", mode: this.mode, display: state.display });

      ws.on("message", (data) => {
        let msg;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          return;
        }
        // Process messages sequentially: 'start' depends on state set by the
        // preceding 'config', and both await slow registry lookups.
        state.queue = state.queue.then(() =>
          this.#onWsMessage(ws, state, msg).catch((err) =>
            this.send(ws, { type: "error", message: err.message })
          )
        );
      });

      ws.on("close", () => {
        this.#cleanup(state);
        this.conns.delete(ws);
        this.log("ws", `client disconnected (${this.conns.size} active)`);
      });
      ws.on("error", () => {});
    });

    return wss;
  }

  async #onWsMessage(ws, state, msg) {
    switch (msg.type) {
      case "config":
        if (msg.serial) {
          const resolved = await this.#clientForSerial(msg.serial).catch(() => null);
          state.serial = msg.serial;
          state.client = resolved?.client ?? null;
          // Only commit the session serial when it is actually usable.
          if (resolved) this.session.serial = msg.serial;
          if (!resolved) {
            this.log("emulator", `serial ${msg.serial} has no open gRPC endpoint (launch it with -grpc or via WebMulator)`);
          }
        }
        if (msg.stream) state.stream = { ...this.session.stream, ...msg.stream };
        if (msg.display) state.display = msg.display;
        this.send(ws, { type: "config", ok: true });
        return;

      case "start":
        if (this.mode === "auto") await this.resolveMode();
        state.mode = this.mode;
        if (!state.serial) {
          state.serial = this.session.serial ?? (await this.manager.pickSerial().catch(() => null));
        }
        if (!state.serial) throw new Error("No emulator found. Start one first.");
        if (!state.client) {
          const resolved = await this.#clientForSerial(state.serial);
          state.client = resolved?.client ?? null;
          // iOS simulators stream fine without a control client (video-only
          // until the WebDriverAgent control plane is up).
          if (!resolved && !this.isIos(state.serial)) {
            throw new Error(
              `Cannot control ${state.serial}: no open gRPC endpoint. ` +
              `Start it from this app (AVD -> Start AVD) or launch it with -grpc.`
            );
          }
        }
        state.display = this.session.display;
        await this.#startStream(ws, state);
        return;

      case "jsep":
        await this.#onJsep(ws, state, msg.jsep ?? {});
        return;

      case "control":
        await this.#onControl(ws, state, msg);
        return;

      case "bye":
        this.#cleanup(state);
        return;

      default:
        this.send(ws, { type: "error", message: `unknown message type: ${msg.type}` });
    }
  }

  async #startStream(ws, state) {
    // Resolve the display size of the selected emulator for input mapping.
    if (state.client) {
      try {
        const status = await state.client.getStatus(4000);
        const details = status.guestConfig?.["avdDetails"] ?? "";
        const w = Number((details.match(/hw\.lcd\.width:\s*(\d+)/) || [])[1]);
        const h = Number((details.match(/hw\.lcd\.height:\s*(\d+)/) || [])[1]);
        if (w && h) state.display = { width: w, height: h };
      } catch {}
    }
    if (state.mode === "relay") {
      const sender = new WebrtcSender({ fps: state.stream.fps });
      // iOS simulators have no screenrecord: stream via simctl screenshots.
      const source = this.isIos(state.serial)
        ? new IosSource({
            udid: state.serial,
            width: state.stream.width,
            height: state.stream.height,
            fps: Math.min(state.stream.fps, 10),
            bitrate: state.stream.bitrate,
            ffmpegPath: this.opts.ffmpegPath,
            simctl: this.iosManager,
          })
        : new AdaptiveSource({
            adbPath: this.opts.adbPath,
            serial: state.serial,
            width: state.stream.width,
            height: state.stream.height,
            fps: state.stream.fps,
            bitrate: state.stream.bitrate,
            ffmpegPath: this.opts.ffmpegPath,
          });
      state.sender = sender;
      state.source = source;
      this.lastSender = sender;
      this.lastSource = source;

      sender.on("candidate", (candidate) => this.send(ws, { type: "jsep", jsep: { candidate } }));
      sender.on("dtlsState", (s) => {
        // Guarantee a fresh decodable keyframe for a just-connected peer: if
        // nothing has been sent yet, restart screenrecord so a new
        // SPS/PPS/IDR arrives (static screens otherwise produce no frames).
        if (s === "connected" && !state.sentAnyFrame) {
          this.log("rtp", "DTLS up with no frames yet — forcing fresh keyframe");
          source.requestKeyframe();
        }
      });
      sender.on("iceState", (iceState) => this.send(ws, { type: "info", iceState }));
      sender.on("connectionState", (connectionState) =>
        this.send(ws, { type: "info", connectionState })
      );
      sender.on("rtpError", (err) => this.log("rtp", err.message));
      sender.on("pli", () => {
        this.log("rtp", "PLI received — restarting screenrecord for keyframe");
        source.requestKeyframe();
      });

      source.on("frame", (frame) => {
        state.frameCount = (state.frameCount || 0) + 1;
        state.sentAnyFrame = true;
        // Inject cached SPS/PPS before IDR frames: screenrecord only emits
        // parameter sets once at stream start, but a browser that joins later
        // needs them in-band before it can decode any keyframe.
        if (state.params && frame.nals.length > 0 && nalType(frame.nals[0]) === 5) {
          sender.sendFrame({ nals: [state.params.sps, state.params.pps, ...frame.nals] });
        } else {
          sender.sendFrame(frame);
        }
      });
      source.on("sps", (sps) => {
        state.sps = sps;
        this.send(ws, { type: "info", sps });
      });
      source.on("displaySize", (size) => {
        // screencap sources report the real display geometry (e.g. the XR
        // headset's 2560x2558 panel) — used for input coordinate mapping.
        state.display = { width: size.width, height: size.height };
        this.send(ws, { type: "info", display: state.display });
      });
      source.on("mode", (mode) => {
        this.log("source", `using ${mode} frame source for ${state.serial}`);
        this.send(ws, { type: "info", sourceMode: mode });
      });
      source.on("params", (params) => {
        state.params = params;
      });
      source.on("exit", (e) => {
        this.log("screenrecord", `exited (${e.code ?? e.signal})`);
        this.send(ws, { type: "info", sourceExit: e });
      });
      source.on("restart", (r) => {
        this.log("screenrecord", `restart scheduled: ${JSON.stringify(r)}`);
        this.send(ws, { type: "info", sourceRestart: r });
      });
      source.on("stderr", (l) => {
        this.log("screenrecord", l);
        if (/INVALID_LAYER_STACK|display state/i.test(l)) {
          // Display slept mid-stream: wake it and force a fresh keyframe.
          this.manager.wakeDisplay(state.serial).catch(() => {});
          source.requestKeyframe();
        }
      });
      source.on("error", (err) => this.log("screenrecord", err.message));

      // Wake the display first: screenrecord fails with INVALID_LAYER_STACK
      // when the emulator screen has gone to sleep.
      await this.manager.wakeDisplay(state.serial).catch(() => {});

      source.start();
      this.send(ws, {
        type: "start",
        mode: "relay",
        display: state.display,
        stream: {
          width: state.stream.width,
          height: state.stream.height,
          fps: state.stream.fps,
        },
      });
      return;
    }

    // native mode
    const rtc = state.client ?? this.emulator;
    const guid = await rtc.requestRtcStream();
    state.rtcGuid = guid;
    state.rtcStream = rtc.receiveJsepMessages(guid, (jsep) => {
      if (!state.closed) this.send(ws, { type: "jsep", jsep });
    });
    this.send(ws, { type: "start", mode: "native", display: state.display });
  }

  async #onJsep(ws, state, jsep) {
    if (state.mode === "relay") {
      if (jsep.sdp) {
        if (!state.sender || !state.source) throw new Error("Stream not started");
        const sps = await state.source.waitForSps(4000);
        const answer = await state.sender.handleOffer(jsep.sdp, sps?.profileLevelId);
        this.send(ws, { type: "jsep", jsep: { sdp: answer } });
        return;
      }
      if (jsep.candidate) {
        state.sender?.addCandidate(jsep.candidate);
        return;
      }
      if (jsep.bye) this.#cleanup(state);
      return;
    }

    if (state.mode === "native") {
      if (!state.rtcGuid) throw new Error("Stream not started");
      await this.emulator.sendJsepMessage(state.rtcGuid, jsep);
      if (jsep.bye) this.#cleanup(state);
      return;
    }
  }

  async #onControl(ws, state, msg) {
    if (this.isIos(state.serial)) {
      await this.#onIosControl(ws, state, msg);
      return;
    }
    if (!state.client) {
      this.send(ws, { type: "error", message: "No emulator selected" });
      return;
    }
    const emu = state.client;
    const { action } = msg;
    if (action === "touch") {
      const now = Date.now();
      if (now - state.lastTouchAt < 16) return; // ~60Hz throttle
      state.lastTouchAt = now;
      const touches = (msg.touches || []).map((t) => ({
        x: Math.round(t.x),
        y: Math.round(t.y),
        identifier: t.id ?? 0,
        pressure: t.pressure ?? 1,
      }));
      await emu.sendTouch({ touches, display: msg.display ?? 0 });
      return;
    }
    if (action === "mouse") {
      const now = Date.now();
      if (now - state.lastMouseAt < 16) return;
      state.lastMouseAt = now;
      await emu.sendMouse({
        x: Math.round(msg.x),
        y: Math.round(msg.y),
        buttons: msg.buttons ?? 0,
        display: msg.display ?? 0,
      });
      return;
    }
    if (action === "key") {
      const eventType = msg.eventType === "up" ? 1 : msg.eventType === "press" ? 2 : 0;
      await emu.sendKey({
        codeType: 0, // USB (unused when `key` is set)
        eventType,
        keyCode: msg.keyCode ?? 0,
        key: msg.key ?? "",
        text: msg.text ?? "",
      });
      return;
    }
    if (action === "text") {
      await emu.sendKey({
        codeType: 0,
        eventType: 2,
        keyCode: 0,
        key: "",
        text: msg.text ?? "",
      });
      return;
    }
    throw new Error(`unknown control action: ${action}`);
  }

  /** iOS control via WebDriverAgent: taps, swipes (drag tracking), buttons, text. */
  async #onIosControl(ws, state, msg) {
    if (!state.client) {
      this.send(ws, {
        type: "error",
        message: "WebDriverAgent is not running for this simulator — build & launch it via scripts/setup-wda.sh",
      });
      return;
    }
    const ios = state.client;
    const { action } = msg;
    if (action === "touch") {
      const t = (msg.touches || []).find((t) => t.pressure > 0);
      if (t) {
        // Track drags so a pointer move becomes a swipe, a quick tap a tap.
        const prev = state.iosDrag;
        if (!prev || prev.id !== t.id) {
          state.iosDrag = { id: t.id, x: t.x, y: t.y, lastX: t.x, lastY: t.y };
          await ios.tap(t.x, t.y);
        } else {
          const dx = t.x - prev.lastX;
          const dy = t.y - prev.lastY;
          if (dx * dx + dy * dy > 30 * 30) {
            await ios.swipe(prev.lastX, prev.lastY, t.x, t.y, 120).catch(() => {});
            prev.lastX = t.x;
            prev.lastY = t.y;
          }
        }
      } else if (state.iosDrag) {
        state.iosDrag = null; // touch ended
      }
      return;
    }
    if (action === "mouse") {
      await ios.tap(msg.x ?? 0, msg.y ?? 0);
      return;
    }
    if (action === "key") {
      const key = msg.key ?? "";
      const button =
        key === "GoHome"
          ? "home"
          : key === "Power"
            ? "lock"
            : key === "AudioVolumeUp"
              ? "volumeUp"
              : key === "AudioVolumeDown"
                ? "volumeDown"
                : null;
      if (button) {
        if (msg.eventType !== "up") await ios.pressButton(button);
        return;
      }
      // Printable character -> type into the focused field (keydown only).
      if (msg.eventType !== "up" && key && key.length === 1) {
        await ios.typeText(key).catch(() => {});
      }
      return;
    }
    if (action === "text") {
      await ios.typeText(msg.text ?? "");
      return;
    }
  }

  #cleanup(state) {
    if (state.closed) return;
    state.closed = true;
    if (state.source) state.source.stop();
    if (state.sender) state.sender.close();
    if (state.rtcStream) state.rtcStream.cancel();
    state.source = null;
    state.sender = null;
    state.rtcStream = null;
    if (this.lastSender === state.sender) this.lastSender = null;
  }

  // ---------------- lifecycle ----------------

  async start(port = this.opts.port) {
    if (this.started) return this.server;
    const app = this.#http();
    this.server = http.createServer(app);
    const wss = this.#ws();
    this.server.on("upgrade", (req, socket, head) => {
      const { pathname } = new URL(req.url, "http://localhost");
      if (pathname === "/ws") {
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
      } else {
        socket.destroy();
      }
    });

    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, () => resolve());
    });

    this.manager.on("log", ({ serial, line }) => this.log("emulator", `${serial}: ${line}`));
    // Discover running emulators and pick a sensible default: the first one
    // with an open (unauthenticated) gRPC endpoint.
    await this.#refreshRegistry(true).catch(() => {});
    if (!this.session.serial) {
      const running = await this.manager.listRunning().catch(() => []);
      for (const serial of running) {
        if (this.grpcForSerial.has(serial)) {
          this.session.serial = serial;
          break;
        }
      }
    }
    await this.refreshStatus().catch(() => {});
    await this.resolveMode();
    this.started = true;
    this.log("server", `WebMulator listening on http://localhost:${port}`);
    return this.server;
  }

  async stop() {
    for (const ws of this.conns.keys()) {
      try {
        ws.close();
      } catch {}
    }
    if (this.server) await new Promise((r) => this.server.close(r));
  }
}

// CLI entry
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const server = new WebmulatorServer();
  server.start().catch((err) => {
    console.error("Failed to start:", err);
    process.exit(1);
  });
  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
