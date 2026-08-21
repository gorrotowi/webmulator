// WebMulator browser client.
//  - WebSocket signaling (JSEP relay) to the server
//  - RTCPeerConnection renders emulator frames into <video>
//  - Input (pointer/keyboard) is sent to the server, which injects it into
//    the emulator over gRPC (EmulatorController/sendTouch|sendKey|sendMouse)
//  - WebRTC getStats() drives the FPS/bitrate overlay

const $ = (id) => document.getElementById(id);

const els = {
  video: $("screen"),
  placeholder: $("videoPlaceholder"),
  placeholderText: $("placeholderText"),
  spinner: $("spinner"),
  connectBtn: $("connectBtn"),
  connState: $("connState"),
  statusDot: $("statusDot"),
  modeBadge: $("modeBadge"),
  stats: {
    fps: $("statFps"),
    bitrate: $("statBitrate"),
    res: $("statRes"),
    rtt: $("statRtt"),
    jitter: $("statJitter"),
  },
  deviceList: $("deviceList"),
  stopEmuBtn: $("stopEmuBtn"),
  emuDot: $("emuDot"),
  emuStatusText: $("emuStatusText"),
  streamW: $("streamW"),
  streamH: $("streamH"),
  streamFps: $("streamFps"),
  log: $("log"),
  toast: $("toast"),
  muteBtn: $("muteBtn"),
  screenshotBtn: $("screenshotBtn"),
};

const state = {
  ws: null,
  pc: null,
  mode: null,
  display: null,
  remoteDescriptionSet: false,
  pendingCandidates: [],
  connected: false,
  statsTimer: null,
  lastStats: { framesDecoded: 0, bytesReceived: 0, at: 0 },
  activeTouches: new Map(),
  devices: [],
  serial: null,
  launching: false,
  launchingAvd: null,
};

// ---------------------------------------------------------------- helpers

function toast(msg, isError = false) {
  els.toast.textContent = msg;
  els.toast.classList.toggle("error", isError);
  els.toast.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => els.toast.classList.remove("show"), 3500);
}

function logLine(line) {
  const el = els.log;
  el.textContent += line + "\n";
  if (el.textContent.length > 20000) el.textContent = el.textContent.slice(-15000);
  el.scrollTop = el.scrollHeight;
}

function setConn(conn, label) {
  state.connected = conn === "connected";
  els.statusDot.className = "status-dot " + conn;
  els.connState.textContent = label;
  els.connectBtn.textContent = state.connected ? "Disconnect" : "Connect";
  if (conn === "connected") els.placeholder.classList.add("hidden");
}

function wsSend(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(obj));
  }
}

// ---------------------------------------------------------------- signaling

function connect() {
  if (state.ws && state.ws.readyState <= WebSocket.OPEN) {
    // disconnect
    disconnect();
    return;
  }
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  state.ws = ws;
  setConn("connecting", "connecting…");

  ws.onopen = () => {
    logLine("WS connected");
    wsSend({
      type: "config",
      serial: state.serial || null,
      stream: {
        width: Number(els.streamW.value),
        height: Number(els.streamH.value),
        fps: Number(els.streamFps.value),
      },
    });
    wsSend({ type: "start" });
  };

  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleWs(msg);
  };

  ws.onclose = () => {
    logLine("WS closed");
    teardownPeer();
    setConn("error", "offline");
    state.ws = null;
  };
  ws.onerror = () => {
    setConn("error", "ws error");
  };
}

function disconnect() {
  wsSend({ type: "bye" });
  if (state.ws) state.ws.close();
  state.ws = null;
  teardownPeer();
  setConn("error", "offline");
}

async function handleWs(msg) {
  switch (msg.type) {
    case "hello":
      if (msg.mode) state.mode = msg.mode;
      if (msg.display) state.display = msg.display;
      updateModeBadge();
      break;

    case "start":
      state.mode = msg.mode;
      state.display = msg.display || state.display;
      updateModeBadge();
      await createPeer();
      break;

    case "jsep":
      await handleJsep(msg.jsep ?? {});
      break;

    case "info":
      if (msg.sps) logLine(`source SPS: profile-level-id=${msg.sps.profileLevelId}`);
      if (msg.iceState) logLine(`ice: ${msg.iceState}`);
      if (msg.connectionState) logLine(`peer: ${msg.connectionState}`);
      if (msg.sourceExit) logLine(`screenrecord exited (${msg.sourceExit.code ?? msg.sourceExit.signal})`);
      if (msg.sourceRestart) logLine(`screenrecord restart #${msg.sourceRestart.attempt}`);
      break;

    case "log":
      logLine(msg.line);
      break;

    case "error":
      toast("Server error: " + msg.message, true);
      logLine("ERROR: " + msg.message);
      els.spinner.classList.add("hidden");
      els.placeholderText.textContent = "Connection failed: " + msg.message;
      break;
  }
}

async function handleJsep(jsep) {
  if (jsep.start) {
    // native mode: emulator sent its RTCConfiguration. Strip ICE servers —
    // the emulator runs on localhost and only emits host candidates.
    const config = { ...jsep.start, iceServers: [] };
    state.pc = new RTCPeerConnection(config);
    wirePeer(state.pc);
    state.pc.addTransceiver("video", { direction: "recvonly" });
    state.pc.addTransceiver("audio", { direction: "recvonly" });
    const offer = await state.pc.createOffer();
    await state.pc.setLocalDescription(offer);
    wsSend({ type: "jsep", jsep: { sdp: offer } });
    return;
  }

  if (jsep.sdp) {
    if (!state.pc) return;
    await state.pc.setRemoteDescription(new RTCSessionDescription(jsep.sdp));
    state.remoteDescriptionSet = true;
    for (const c of state.pendingCandidates.splice(0)) {
      state.pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
    }
    return;
  }

  if (jsep.candidate) {
    if (!state.pc || !state.remoteDescriptionSet) {
      state.pendingCandidates.push(jsep.candidate);
    } else {
      state.pc.addIceCandidate(new RTCIceCandidate(jsep.candidate)).catch(() => {});
    }
    return;
  }

  if (jsep.bye) {
    teardownPeer();
    setConn("error", "bye");
  }
}

async function createPeer() {
  teardownPeer();
  // relay mode: server is the peer; we only receive video.
  state.pc = new RTCPeerConnection({ iceServers: [] });
  wirePeer(state.pc);
  state.pc.addTransceiver("video", { direction: "recvonly" });
  const offer = await state.pc.createOffer();
  await state.pc.setLocalDescription(offer);
  wsSend({ type: "jsep", jsep: { sdp: offer } });
}

function wirePeer(pc) {
  pc.ontrack = (e) => {
    const stream = els.video.srcObject || new MediaStream();
    if (!stream.getTracks().some((t) => t.id === e.track.id)) stream.addTrack(e.track);
    els.video.srcObject = stream;
    els.placeholderText.textContent = "Starting stream…";
    els.video.play().catch(() => {});
  };
  pc.onicecandidate = (e) => {
    if (e.candidate) wsSend({ type: "jsep", jsep: { candidate: e.candidate } });
  };
  pc.onconnectionstatechange = () => {
    const st = pc.connectionState;
    logLine(`rtc connection: ${st}`);
    if (st === "connected") {
      setConn("connected", "connected");
      els.placeholder.classList.add("hidden");
      startStats();
    } else if (st === "failed" || st === "closed" || st === "disconnected") {
      stopStats();
      if (st !== "disconnected") setConn("error", st);
    }
  };
  pc.oniceconnectionstatechange = () => {
    const st = pc.iceConnectionState;
    if (st === "failed") {
      toast("ICE failed — check that the server can reach the emulator", true);
    }
  };
}

function teardownPeer() {
  stopStats();
  state.remoteDescriptionSet = false;
  state.pendingCandidates = [];
  if (state.pc) {
    try {
      state.pc.close();
    } catch {}
    state.pc = null;
  }
  els.video.srcObject = null;
  resetStats();
}

// ---------------------------------------------------------------- stats

function resetStats() {
  state.lastStats = { framesDecoded: 0, bytesReceived: 0, at: 0 };
  for (const k of Object.keys(els.stats)) els.stats[k].textContent = "–";
}

function startStats() {
  stopStats();
  state.statsTimer = setInterval(async () => {
    if (!state.pc) return;
    let inbound, pair;
    try {
      const stats = await state.pc.getStats();
      stats.forEach((s) => {
        if (s.type === "inbound-rtp" && s.kind === "video") inbound = s;
        if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") pair = s;
      });
    } catch {
      return;
    }
    const now = Date.now();
    const dt = (now - state.lastStats.at) / 1000;
    if (dt > 0.2 && inbound) {
      const fps = (inbound.framesDecoded - state.lastStats.framesDecoded) / dt;
      const bitrate =
        ((inbound.bytesReceived - state.lastStats.bytesReceived) * 8) / dt;
      els.stats.fps.textContent = fps.toFixed(1);
      els.stats.bitrate.textContent = bitrate > 1e6 ? (bitrate / 1e6).toFixed(1) + " Mb/s" : Math.round(bitrate / 1e3) + " kb/s";
      els.stats.res.textContent =
        inbound.frameWidth && inbound.frameHeight
          ? `${inbound.frameWidth}×${inbound.frameHeight}`
          : "–";
      els.stats.jitter.textContent = inbound.jitter != null ? inbound.jitter.toFixed(1) + " ms" : "–";
      state.lastStats = {
        framesDecoded: inbound.framesDecoded,
        bytesReceived: inbound.bytesReceived,
        at: now,
      };
    }
    if (pair) {
      els.stats.rtt.textContent = pair.currentRoundTripTime != null
        ? (pair.currentRoundTripTime * 1000).toFixed(0) + " ms"
        : "–";
    }
  }, 1000);
}

function stopStats() {
  if (state.statsTimer) {
    clearInterval(state.statsTimer);
    state.statsTimer = null;
  }
}

// ---------------------------------------------------------------- input

function videoRect() {
  const v = els.video;
  const r = v.getBoundingClientRect();
  const vw = v.videoWidth;
  const vh = v.videoHeight;
  if (!vw || !vh) return r;
  const scale = Math.min(r.width / vw, r.height / vh);
  const w = vw * scale;
  const h = vh * scale;
  return {
    left: r.left + (r.width - w) / 2,
    top: r.top + (r.height - h) / 2,
    width: w,
    height: h,
  };
}

function toDisplay(clientX, clientY) {
  const r = videoRect();
  const d = state.display || { width: 1080, height: 2400 };
  return {
    x: Math.max(0, Math.min(d.width, ((clientX - r.left) / r.width) * d.width)),
    y: Math.max(0, Math.min(d.height, ((clientY - r.top) / r.height) * d.height)),
  };
}

function sendTouch(id, x, y, pressure) {
  wsSend({
    type: "control",
    action: "touch",
    touches: [{ id, x, y, pressure }],
  });
}

const videoEl = els.video;
const videoWrap = $("videoWrap");

videoEl.addEventListener("pointerdown", (e) => {
  if (!state.connected) return;
  try {
    videoEl.setPointerCapture(e.pointerId);
  } catch {
    /* pointer may already be gone (synthetic events) */
  }
  if (e.pointerType === "mouse") {
    const { x, y } = toDisplay(e.clientX, e.clientY);
    wsSend({ type: "control", action: "mouse", x, y, buttons: 1 });
  } else {
    const { x, y } = toDisplay(e.clientX, e.clientY);
    state.activeTouches.set(e.pointerId, { x, y });
    sendTouch(e.pointerId, x, y, 1);
  }
});

videoEl.addEventListener("pointermove", (e) => {
  if (!state.connected) return;
  if (e.pointerType === "mouse") {
    if (e.buttons === 0) return;
    const { x, y } = toDisplay(e.clientX, e.clientY);
    wsSend({ type: "control", action: "mouse", x, y, buttons: 1 });
  } else {
    const t = state.activeTouches.get(e.pointerId);
    if (!t) return;
    const { x, y } = toDisplay(e.clientX, e.clientY);
    t.x = x;
    t.y = y;
    sendTouch(e.pointerId, x, y, 1);
  }
});

function pointerUp(e) {
  if (e.pointerType === "mouse") {
    const { x, y } = toDisplay(e.clientX, e.clientY);
    wsSend({ type: "control", action: "mouse", x, y, buttons: 0 });
  } else {
    if (state.activeTouches.has(e.pointerId)) {
      sendTouch(e.pointerId, 0, 0, 0);
      state.activeTouches.delete(e.pointerId);
    }
  }
}
videoEl.addEventListener("pointerup", pointerUp);
videoEl.addEventListener("pointercancel", pointerUp);
videoEl.addEventListener("contextmenu", (e) => e.preventDefault());

const SPECIAL_KEYS = new Set([
  "Enter", "Tab", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft",
  "ArrowRight", "Home", "End", "PageUp", "PageDown",
]);

function isTypingTarget(e) {
  return e.target.tagName === "INPUT" || e.target.tagName === "SELECT" || e.target.tagName === "TEXTAREA";
}

window.addEventListener("keydown", (e) => {
  if (!state.connected || isTypingTarget(e)) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  let key = e.key;
  if (key === "Home") key = "GoHome";
  if (key === "Escape") key = "GoBack";
  if (key.length > 1 && !SPECIAL_KEYS.has(key)) return;
  e.preventDefault();
  wsSend({ type: "control", action: "key", key, eventType: "down" });
});

window.addEventListener("keyup", (e) => {
  if (!state.connected || isTypingTarget(e)) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  let key = e.key;
  if (key === "Home") key = "GoHome";
  if (key === "Escape") key = "GoBack";
  if (key.length > 1 && !SPECIAL_KEYS.has(key)) return;
  wsSend({ type: "control", action: "key", key, eventType: "up" });
});

document.querySelectorAll(".controls-overlay .chip[data-key]").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (!state.connected) {
      toast("Connect first", true);
      return;
    }
    wsSend({ type: "control", action: "key", key: btn.dataset.key, eventType: "press" });
  });
});

els.muteBtn.addEventListener("click", () => {
  els.video.muted = !els.video.muted;
  els.muteBtn.textContent = els.video.muted ? "🔇" : "🔊";
});

els.screenshotBtn.addEventListener("click", async () => {
  try {
    const res = await fetch("/api/screenshot");
    if (!res.ok) throw new Error((await res.json()).error || res.statusText);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `webmulator-${Date.now()}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (err) {
    toast("Screenshot failed: " + err.message, true);
  }
});

// ---------------------------------------------------------------- emulator mgmt

function updateModeBadge() {
  els.modeBadge.textContent = state.mode || "–";
  els.modeBadge.className = "mode-badge" + (state.mode ? " " + state.mode : "");
}

async function pollStatus() {
  try {
    const res = await fetch("/api/status");
    if (!res.ok) return;
    const s = await res.json();
    updateModeBadge();

    // Single device list: running emulators and stopped AVDs. Tapping a row
    // selects (or launches) that device.
    const devices = s.devices || [];
    state.devices = devices;
    renderDevices(devices);

    // emulator status
    const { grpcUp, booted } = s;
    if (grpcUp && booted) {
      els.emuDot.className = "dot up";
      els.emuStatusText.textContent = `up · ${s.serial || "?"}` + (s.display ? ` · ${s.display.width}×${s.display.height}` : "") + (s.grpcPort ? ` · :${s.grpcPort}` : "");
    } else if (grpcUp) {
      els.emuDot.className = "dot booting";
      els.emuStatusText.textContent = "booting…";
    } else {
      els.emuDot.className = "dot down";
      els.emuStatusText.textContent = "emulator not reachable";
    }
    if (s.mode) state.mode = s.mode;
  } catch {
    /* ignore */
  }
}

// Single device list: tap a row to select a running emulator, or to launch a
// stopped AVD and select it once it is ready.

function renderDevices(devices) {
  const list = els.deviceList;
  list.innerHTML = "";
  if (!devices || devices.length === 0) {
    const hint = document.createElement("p");
    hint.className = "hint";
    hint.textContent = "No devices found. Start an emulator first.";
    list.appendChild(hint);
    return;
  }
  for (const dev of devices) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "device-row";
    row.dataset.serial = dev.serial || "";
    row.dataset.avd = dev.avd || "";
    row.dataset.kind = dev.kind;
    row.dataset.launching = dev.kind === "stopped" && state.launchingAvd === dev.avd ? "1" : "0";
    if (dev.kind === "running" && dev.serial === state.serial) row.classList.add("active");
    // iOS simulators always stream (video) even without WDA control.
    if (dev.kind === "running" && !dev.grpcPort && dev.platform !== "ios") row.classList.add("disabled");
    if (dev.kind === "stopped" && state.launchingAvd === dev.avd) row.classList.add("active");

    const dot = document.createElement("span");
    dot.className = "dot";
    if (dev.kind === "running") dot.className += dev.booted ? " up" : " booting";
    else if (state.launchingAvd === dev.avd) dot.className += " launching";
    else dot.className += " down";

    const main = document.createElement("span");
    main.className = "device-main";
    const name = document.createElement("span");
    name.className = "device-name";
    name.textContent = dev.avd || dev.serial || "?";
    const meta = document.createElement("span");
    meta.className = "device-meta";
    meta.textContent =
      dev.kind === "running"
        ? `${dev.serial}${dev.grpcPort ? ` · :${dev.grpcPort}` : ""}`
        : "not running";
    main.append(name, meta);

    const tag = document.createElement("span");
    tag.className = "device-tag";
    if (dev.kind === "running") {
      if (!dev.grpcPort) {
        tag.textContent = dev.platform === "ios" ? "no WDA" : "no gRPC";
        tag.className += " nogrpc";
      } else if (dev.booted) {
        tag.textContent = "running";
        tag.className += " running";
      } else {
        tag.textContent = "booting";
        tag.className += " booting";
      }
    } else {
      tag.textContent = state.launchingAvd === dev.avd ? "launching…" : "tap to launch";
      tag.className += " launch";
    }

    row.append(dot, main, tag);
    row.addEventListener("click", () => onDeviceRowClick(dev));
    list.appendChild(row);
  }
}

async function onDeviceRowClick(dev) {
  if (dev.kind === "stopped") {
    await launchDevice(dev.avd);
    return;
  }
  if (!dev.grpcPort && dev.platform !== "ios") return; // Android without gRPC
  selectDevice(dev.serial);
}

/** Select a running emulator (highlight + reconnect if streaming). */
async function selectDevice(serial) {
  if (state.serial === serial && state.connected) return;
  state.serial = serial;
  renderDevices(state.devices);
  if (state.connected) {
    toast(`Switching to ${serial}…`);
    disconnect();
    setTimeout(connect, 400);
  }
}

async function fetchStatus() {
  try {
    const res = await fetch("/api/status");
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/** Launch a stopped AVD, wait for boot, then select it (and reconnect if needed). */
async function launchDevice(avd) {
  if (state.launching) return;
  state.launching = true;
  state.launchingAvd = avd;
  renderDevices(state.devices);
  const wasConnected = state.connected;
  try {
    toast(`Launching ${avd}…`);
    const res = await fetch("/api/emulator/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ avd, headless: true }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || res.statusText);

    // Poll until the device is booted and has an open gRPC endpoint.
    const deadline = Date.now() + 240000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3000));
      const s = await fetchStatus();
      if (!s) continue;
      const dev = (s.devices || []).find(
        (d) =>
          d.kind === "running" &&
          d.avd === avd &&
          d.booted &&
          (d.grpcPort || d.platform === "ios")
      );
      if (dev) {
        state.serial = dev.serial;
        state.devices = s.devices;
        state.launchingAvd = null;
        renderDevices(state.devices);
        toast(`${avd} ready (${dev.serial})`);
        if (wasConnected) {
          disconnect();
          setTimeout(connect, 400);
        }
        return;
      }
    }
    throw new Error(`Timed out waiting for ${avd} to boot`);
  } catch (err) {
    toast("Launch failed: " + err.message, true);
  } finally {
    state.launching = false;
    state.launchingAvd = null;
    renderDevices(state.devices);
  }
}

els.stopEmuBtn.addEventListener("click", async () => {
  try {
    const res = await fetch("/api/emulator/stop", { method: "POST" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    toast("Emulator stopped");
  } catch (err) {
    toast("Stop failed: " + err.message, true);
  }
});

els.connectBtn.addEventListener("click", connect);

// ---------------------------------------------------------------- mobile sheet

const sidebar = $("sidebar");
const backdrop = $("backdrop");
const menuBtn = $("menuBtn");

function closeSheet() {
  sidebar.classList.remove("open");
  backdrop.classList.remove("show");
}

menuBtn.addEventListener("click", () => {
  const open = sidebar.classList.toggle("open");
  backdrop.classList.toggle("show", open);
});
backdrop.addEventListener("click", closeSheet);
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeSheet();
});

// ---------------------------------------------------------------- boot

setInterval(pollStatus, 2500);

// Default-select the first usable running emulator so Connect works out of
// the box (the poll above may still be populating).
async function defaultSelection() {
  const s = await fetchStatus();
  if (!s) return;
  const devices = s.devices || [];
  const usable =
    devices.find((d) => d.kind === "running" && d.grpcPort && d.serial === s.serial) ||
    devices.find((d) => d.kind === "running" && d.grpcPort && d.booted);
  if (!state.serial && usable) state.serial = usable.serial;
  renderDevices(devices);
}

defaultSelection();
pollStatus();
logLine("WebMulator client ready. Choose an emulator and press Connect.");

// Debug hook (used by test/browser.test.mjs)
window.__wmDebug = {
  get pc() {
    return state.pc;
  },
};
