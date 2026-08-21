// Real-browser end-to-end test: launches headless Chrome, connects to the web
// app, and verifies the emulator screen actually decodes and plays.
//
//   Chrome (WebRTC receiver + H.264 decoder)
//     ▲ WebRTC
//   server (werift sender) ◄─ screenrecord H.264 ◄─ emulator (adb)
//     ▲ gRPC control plane
//
// Skipped when Chrome is unavailable or no emulator is reachable.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

import { WebmulatorServer } from "../src/server.mjs";
import { EmulatorClient } from "../src/emulator-client.mjs";
import { config } from "../src/config.mjs";

const PORT = 8096;
const CHROME =
  process.env.CHROME_BIN ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const emulator = new EmulatorClient(config.grpcAddress);

async function emulatorUp() {
  try {
    await emulator.ping();
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---- minimal CDP client over WebSocket ----
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      ws.on("open", resolve);
      ws.on("error", reject);
    });
    ws.on("message", (d) => {
      const msg = JSON.parse(d.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value;
  }
}

async function launchChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "webmulator-chrome-"));
  const port = 9333 + Math.floor(Math.random() * 1000);
  const chrome = spawn(CHROME, [
    "--headless=new",
    "--no-first-run",
    "--no-default-browser-check",
    "--autoplay-policy=no-user-gesture-required",
    "--use-fake-ui-for-media-stream",
    "--mute-audio",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "about:blank",
  ], { stdio: "ignore" });

  // wait for the devtools endpoint
  let targets;
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://localhost:${port}/json`);
      targets = await res.json();
      if (targets.length) break;
    } catch {}
    await sleep(250);
  }
  if (!targets?.length) {
    chrome.kill("SIGKILL");
    throw new Error("Chrome devtools endpoint did not come up");
  }
  const page = targets.find((t) => t.type === "page");
  const cdp = new Cdp(new WebSocket(page.webSocketDebuggerUrl));
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  return { chrome, cdp, port, profile };
}

test("browser: real Chrome decodes the emulator stream", async (t) => {
  if (!(await emulatorUp())) return t.skip("no emulator gRPC endpoint");
  if (!fs.existsSync(CHROME)) return t.skip(`Chrome not found at ${CHROME}`);
  if (os.platform() !== "darwin" && os.platform() !== "linux") return t.skip("Chrome path not configured for this OS");

  const server = new WebmulatorServer({
    port: PORT,
    grpcAddress: config.grpcAddress,
    mode: "relay",
    stream: { width: 360, height: 800, fps: 15, bitrate: 2_000_000 },
  });
  await server.start(PORT);
  t.after(() => server.stop());

  // Keep the screen busy so screenrecord produces frames: open the launcher
  // app drawer and close it in a loop (guaranteed animation on any device).
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileP = promisify(execFile);
  const adb = (args) => execFileP(config.adbPath, ["-s", config.adbSerial || "emulator-5558", ...args], { timeout: 8000 }).catch(() => {});
  // Clean up screenrecord processes left behind by previous test runs: they
  // all compete for the display encoder and starve the real stream.
  await adb(["shell", "pkill", "-f", "screenrecord"]);
  await sleep(800);
  await adb(["shell", "input", "keyevent", "3"]); // HOME
  const anim = setInterval(async () => {
    await adb(["shell", "input", "swipe", "540", "2300", "540", "300", "400"]);
    await adb(["shell", "input", "swipe", "540", "300", "540", "2300", "400"]);
  }, 1700);
  t.after(() => clearInterval(anim));
  await sleep(1500);

  const { chrome, cdp, profile } = await launchChrome();
  t.after(() => {
    chrome.kill("SIGKILL");
    fs.rmSync(profile, { recursive: true, force: true });
  });

  await cdp.send("Page.navigate", { url: `http://localhost:${PORT}/` });
  await sleep(1500);

  // Click Connect and wait for the video to start.
  const clickResult = await cdp.eval(`(() => {
    document.getElementById("connectBtn").click();
    return true;
  })()`);
  assert.equal(clickResult, true);

  // Wait for video frames to decode. On a loaded host the frame rate can be
  // low — we assert on *decoded frames* (the honest end-to-end signal), not
  // on the media clock.
  let video = null;
  let connInfo = null;
  const deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    video = await cdp.eval(`(async () => {
      const v = document.getElementById("screen");
      const pc = window.__wmDebug.pc;
      let st = {};
      if (pc) {
        try {
          const s = await pc.getStats();
          s.forEach((x) => {
            if (x.type === "inbound-rtp" && x.kind === "video") {
              st.frames = x.framesDecoded;
              st.bytes = x.bytesReceived;
            }
          });
        } catch {}
      }
      return {
        readyState: v.readyState,
        w: v.videoWidth,
        h: v.videoHeight,
        t: v.currentTime,
        srcObject: !!v.srcObject,
        state: document.getElementById("connState").textContent,
        ice: pc ? pc.iceConnectionState : null,
        pcstate: pc ? pc.connectionState : null,
        ...st,
      };
    })()`);
    if (video.srcObject && video.w > 0 && video.frames > 0) break;
    await sleep(1000);
  }
  connInfo = video;

  // eslint-disable-next-line no-console
  if (connInfo.w === 0 || connInfo.frames === 0) {
    const s = server.lastSender;
    console.log("SERVER debug:", JSON.stringify(s?.diagnostics?.() ?? "no sender"));
  }
  assert.ok(connInfo.srcObject, "video has a MediaStream");
  assert.ok(connInfo.w > 0 && connInfo.h > 0, `video has dimensions (got ${connInfo.w}x${connInfo.h}, conn=${connInfo.state} ice=${connInfo.ice} pc=${connInfo.pcstate} frames=${connInfo.frames} bytes=${connInfo.bytes})`);
  assert.ok(connInfo.frames > 0, `browser decoded frames (frames=${connInfo.frames} bytes=${connInfo.bytes})`);
  assert.ok(connInfo.bytes > 0, `browser received RTP bytes (bytes=${connInfo.bytes})`);

  // Sample WebRTC stats after a couple of seconds of playback.
  await sleep(2500);
  const stats = await cdp.eval(`(async () => {
    const pc = window.__wmDebug && window.__wmDebug.pc;
    const v = document.getElementById("screen");
    const txt = {
      fps: document.getElementById("statFps").textContent,
      bitrate: document.getElementById("statBitrate").textContent,
      res: document.getElementById("statRes").textContent,
      conn: document.getElementById("connState").textContent,
    };
    return { txt, frames: v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality().totalVideoFrames : null, t: v.currentTime };
  })()`);

  assert.match(stats.txt.conn, /connected/, "connection state is connected");
  assert.notEqual(stats.txt.res, "–", "resolution stats populated");
  assert.ok(stats.frames > 0, "video frames decoded in the browser");

  console.log(`browser test OK — ${stats.txt.res} @ ${stats.txt.fps} fps, ${stats.txt.bitrate}`);
});

test("browser: mobile viewport — sheet, chips and touch input work", async (t) => {
  if (!(await emulatorUp())) return t.skip("no emulator gRPC endpoint");
  if (!fs.existsSync(CHROME)) return t.skip(`Chrome not found at ${CHROME}`);

  const server = new WebmulatorServer({
    port: PORT,
    grpcAddress: config.grpcAddress,
    mode: "relay",
    stream: { width: 360, height: 800, fps: 15, bitrate: 2_000_000 },
  });
  await server.start(PORT);
  t.after(() => server.stop());

  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileP = promisify(execFile);
  const adb = (args) => execFileP(config.adbPath, ["-s", config.adbSerial || "emulator-5558", ...args], { timeout: 8000 }).catch(() => {});
  await adb(["shell", "pkill", "-f", "screenrecord"]);
  await sleep(600);

  const { chrome, cdp, profile } = await launchChrome();
  t.after(() => {
    chrome.kill("SIGKILL");
    fs.rmSync(profile, { recursive: true, force: true });
  });

  // Simulate a phone viewport with touch.
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 3,
    mobile: true,
    screenWidth: 390,
    screenHeight: 844,
  });
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });

  await cdp.send("Page.navigate", { url: `http://localhost:${PORT}/` });
  await sleep(1500);

  // The menu button must be visible on mobile and open the sheet.
  const menuVisible = await cdp.eval(`(() => {
    const b = document.getElementById("menuBtn");
    const r = b.getBoundingClientRect();
    return getComputedStyle(b).display !== "none" && r.width > 0 && r.height > 0;
  })()`);
  assert.equal(menuVisible, true, "menu button visible on mobile");

  await cdp.eval(`document.getElementById("menuBtn").click()`);
  await sleep(400);
  const sheetOpen = await cdp.eval(`document.getElementById("sidebar").classList.contains("open")`);
  assert.equal(sheetOpen, true, "sidebar opens as a sheet on mobile");

  // The serial selector lists emulators; disabled (no-gRPC) ones are marked.
  const options = await cdp.eval(`(() => {
    const sel = document.getElementById("deviceList");
    return [...sel.querySelectorAll(".device-row")].map((r) => ({
      value: r.dataset.serial || r.dataset.avd,
      disabled: r.classList.contains("disabled"),
      kind: r.dataset.kind,
      label: r.textContent.trim(),
    }));
  })()`);
  assert.ok(options.length > 0, "device list populated");
  const usable = options.find((o) => !o.disabled && o.value);
  assert.ok(usable, "at least one selectable device");
  assert.ok(
    options.some((o) => o.kind === "stopped") || usable.kind === "running",
    "device list shows running and/or launchable devices"
  );

  // Close the sheet and check the control chips are touch-sized and wired.
  await cdp.eval(`document.getElementById("backdrop").click()`);
  await sleep(300);
  const chipInfo = await cdp.eval(`(() => {
    const chips = [...document.querySelectorAll(".chip[data-key]")];
    const r = chips[0].getBoundingClientRect();
    return { count: chips.length, w: r.width, h: r.height };
  })()`);
  assert.ok(chipInfo.count >= 6, "control chips present");
  assert.ok(chipInfo.w >= 40 && chipInfo.h >= 40, `chips are touch-sized (${chipInfo.w}x${chipInfo.h})`);

  // Connect and send a touch tap; the app must not show an error toast.
  await cdp.eval(`document.getElementById("connectBtn").click()`);
  // wait until the stream is connected before tapping (tap requires connected)
  const connDeadline = Date.now() + 25000;
  let conn = "";
  while (Date.now() < connDeadline) {
    conn = await cdp.eval(`document.getElementById("connState").textContent`);
    if (conn === "connected") break;
    await sleep(700);
  }
  assert.equal(conn, "connected", `mobile stream connected (got: ${conn})`);
  await cdp.eval(`(() => {
    const v = document.getElementById("screen");
    const r = v.getBoundingClientRect();
    v.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, pointerType: "touch", clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true }));
    v.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, pointerType: "touch", clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true }));
  })()`);
  await sleep(800);
  const toastText = await cdp.eval(`document.getElementById("toast").textContent`);
  assert.ok(!toastText || !/error/i.test(toastText), `no error toast after touch input (toast: "${toastText}")`);

  console.log("browser mobile test OK");
});

test("browser: switching emulator in the UI reconnects the stream", async (t) => {
  if (!(await emulatorUp())) return t.skip("no emulator gRPC endpoint");
  if (!fs.existsSync(CHROME)) return t.skip(`Chrome not found at ${CHROME}`);

  const server = new WebmulatorServer({
    port: PORT,
    grpcAddress: config.grpcAddress,
    mode: "relay",
  });
  await server.start(PORT);
  t.after(() => server.stop());

  const { chrome, cdp, profile } = await launchChrome();
  t.after(() => {
    chrome.kill("SIGKILL");
    fs.rmSync(profile, { recursive: true, force: true });
  });

  await cdp.send("Page.navigate", { url: `http://localhost:${PORT}/` });
  await sleep(3000); // let /api/status populate the selector

  const usable = await cdp.eval(`(() => {
    const list = document.getElementById("deviceList");
    return [...list.querySelectorAll(".device-row")]
      .filter((r) => !r.classList.contains("disabled") && r.dataset.kind === "running")
      .map((r) => r.dataset.serial);
  })()`);
  if (usable.length < 2) {
    console.log("browser switch test skipped — need 2 selectable emulators");
    return t.skip("fewer than 2 selectable emulators");
  }

  // Connect with the first usable emulator (default selection).
  await cdp.eval(`document.getElementById("connectBtn").click()`);
  let conn = "";
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    conn = await cdp.eval(`document.getElementById("connState").textContent`);
    if (conn === "connected") break;
    await sleep(700);
  }
  assert.equal(conn, "connected", `initial connection (got: ${conn})`);
  const firstSerial = await cdp.eval(`(() => {
    const r = document.querySelector("#deviceList .device-row.active");
    return r ? r.dataset.serial : null;
  })()`);

  // Tap the other emulator's row; the app should reconnect automatically.
  const other = usable.find((s) => s !== firstSerial);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll("#deviceList .device-row")]
      .find((r) => r.dataset.serial === "${other}");
    row.click();
  })()`);
  conn = "";
  const deadline2 = Date.now() + 30000;
  while (Date.now() < deadline2) {
    conn = await cdp.eval(`document.getElementById("connState").textContent`);
    if (conn === "connected") break;
    await sleep(700);
  }
  assert.equal(conn, "connected", `reconnected after switching (got: ${conn})`);
  const activeSerial = await cdp.eval(`(() => {
    const r = document.querySelector("#deviceList .device-row.active");
    return r ? r.dataset.serial : null;
  })()`);
  assert.equal(activeSerial, other, `device list shows the new emulator (${activeSerial})`);
  const statusText = await cdp.eval(`document.getElementById("emuStatusText").textContent`);
  assert.match(statusText, new RegExp(other), `status shows the new emulator ("${statusText}")`);

  console.log(`browser switch test OK — ${firstSerial} -> ${other}`);
});

test("browser: device list shows running and launchable devices", async (t) => {
  if (!(await emulatorUp())) return t.skip("no emulator gRPC endpoint");
  if (!fs.existsSync(CHROME)) return t.skip(`Chrome not found at ${CHROME}`);

  const server = new WebmulatorServer({ port: PORT, grpcAddress: config.grpcAddress, mode: "relay" });
  await server.start(PORT);
  t.after(() => server.stop());

  const { chrome, cdp, profile } = await launchChrome();
  t.after(() => {
    chrome.kill("SIGKILL");
    fs.rmSync(profile, { recursive: true, force: true });
  });

  await cdp.send("Page.navigate", { url: `http://localhost:${PORT}/` });
  await sleep(3000); // let /api/status populate the device list

  const opts = await cdp.eval(`(() => {
    const list = document.getElementById("deviceList");
    return [...list.querySelectorAll(".device-row")].map((r) => ({
      serial: r.dataset.serial,
      avd: r.dataset.avd,
      kind: r.dataset.kind,
      disabled: r.classList.contains("disabled"),
      active: r.classList.contains("active"),
      t: r.textContent.trim(),
    }));
  })()`);

  const running = opts.filter((o) => o.kind === "running");
  const stopped = opts.filter((o) => o.kind === "stopped");
  assert.ok(running.length > 0, "device list shows running emulators");
  const usableRunning = running.filter((o) => !o.disabled);
  assert.ok(usableRunning.length > 0, "at least one running emulator is selectable");
  const noGrpc = running.filter((o) => o.disabled);
  if (noGrpc.length > 0) {
    assert.ok(noGrpc.every((o) => /no gRPC/.test(o.t)), "running emulators without gRPC are marked and disabled");
  }
  assert.ok(
    running.some((o) => !o.disabled && /running/.test(o.t)),
    "selectable running emulators are labelled as running"
  );
  if (stopped.length > 0) {
    assert.ok(stopped.every((o) => !o.disabled && /launch/.test(o.t)), "stopped AVDs are labelled for launch");
  }
  // exactly one row should be active (the default selection)
  const active = opts.filter((o) => o.active);
  assert.equal(active.length, 1, "one device is selected by default");
  assert.ok(usableRunning.some((o) => o.serial === active[0]?.serial), "default selection is a usable running emulator");

  console.log("browser device-list test OK");
});
