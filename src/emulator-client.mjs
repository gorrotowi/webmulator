// gRPC client for the Android emulator.
//
// Two services are used:
//  - EmulatorController: the control plane (status, battery, screenshot,
//    touch/key/mouse injection). Available on all host platforms.
//  - Rtc: the emulator's *native* WebRTC signaling service (available on
//    Linux builds). When present we let the browser peer directly with the
//    emulator ("native" mode); otherwise we run "relay" mode where this
//    process sends H.264 frames over its own WebRTC peer connection.

import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROTO_DIR = path.join(__dirname, "..", "proto");

const LOADER_OPTS = {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
  includeDirs: [PROTO_DIR],
};

let cached = null;

function load() {
  if (cached) return cached;
  const controllerDef = protoLoader.loadSync(
    path.join(PROTO_DIR, "emulator_controller.proto"),
    LOADER_OPTS
  );
  const rtcDef = protoLoader.loadSync(path.join(PROTO_DIR, "rtc_service.proto"), LOADER_OPTS);
  cached = {
    controller: grpc.loadPackageDefinition(controllerDef).android.emulation.control,
    rtc: grpc.loadPackageDefinition(rtcDef).android.emulation.control,
  };
  return cached;
}

export class EmulatorClient {
  /**
   * @param {string} address e.g. "localhost:8554"
   */
  constructor(address) {
    this.address = address;
    this.credentials = grpc.credentials.createInsecure();
    this._controller = null;
    this._rtc = null;
    this._nativeAvailable = null; // tri-state cache
  }

  get controller() {
    if (!this._controller) {
      this._controller = new (load().controller.EmulatorController)(this.address, this.credentials);
    }
    return this._controller;
  }

  get rtc() {
    if (!this._rtc) {
      this._rtc = new (load().rtc.Rtc)(this.address, this.credentials);
    }
    return this._rtc;
  }

  /** Unary helper with deadline. */
  #call(fn, request, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const deadline = new Date(Date.now() + timeoutMs);
      fn.call(this.controller, request, { deadline }, (err, res) =>
        err ? reject(err) : resolve(res)
      );
    });
  }

  async ping() {
    await this.#call(this.controller.getStatus, {});
    return true;
  }

  /**
   * Probe a port and verify it serves the given AVD (matches the avdDetails
   * reported by EmulatorController/getStatus). Returns the AVD name if the
   * endpoint is reachable and unauthenticated, otherwise null.
   */
  static async probe(port, timeoutMs = 3000) {
    const client = new EmulatorClient(`localhost:${port}`);
    try {
      const status = await client.getStatus(timeoutMs);
      const details = status?.guestConfig?.["avdDetails"] ?? "";
      const m = details.match(/AvdId:\s*([^\s\n]+)/) ?? details.match(/Name:\s*([^\s\n]+)/);
      return { port, avd: m ? m[1] : null, status };
    } catch {
      return null;
    }
  }

  async getStatus(timeoutMs = 5000) {
    return this.#call(this.controller.getStatus, {}, timeoutMs);
  }

  async getBattery() {
    return this.#call(this.controller.getBattery, {});
  }

  async sendTouch(touchEvent) {
    return this.#call(this.controller.sendTouch, touchEvent, 3000);
  }

  async sendKey(keyEvent) {
    return this.#call(this.controller.sendKey, keyEvent, 3000);
  }

  async sendMouse(mouseEvent) {
    return this.#call(this.controller.sendMouse, mouseEvent, 3000);
  }

  async screenshot({ display = 0, width = 0, height = 0 } = {}) {
    const image = await this.#call(
      this.controller.getScreenshot,
      { format: "PNG", display, width, height },
      10000
    );
    return image;
  }

  // ----- Native WebRTC (Rtc service) -----

  /**
   * Detect whether the emulator serves the Rtc (WebRTC signaling) service.
   * Probe: request a stream, then immediately send "bye" to stop it.
   */
  async hasNativeWebRtc() {
    if (this._nativeAvailable !== null) return this._nativeAvailable;
    try {
      const { id } = await this.#call(this.rtc.requestRtcStream, {}, 4000);
      this._nativeAvailable = !!id?.guid;
      if (this._nativeAvailable) {
        await this.sendJsepMessage(id.guid, { bye: true }).catch(() => {});
      }
    } catch (err) {
      this._nativeAvailable = false;
    }
    return this._nativeAvailable;
  }

  async requestRtcStream() {
    const { id } = await this.#call(this.rtc.requestRtcStream, {}, 5000);
    return id.guid;
  }

  async sendJsepMessage(guid, jsep) {
    const msg = {
      id: { guid },
      message: JSON.stringify(jsep),
    };
    await this.#call(this.rtc.sendJsepMessage, msg, 5000);
  }

  /**
   * Server-streaming receive of JSEP messages for a guid.
   * @param {string} guid
   * @param {(jsep: object) => void} onMessage
   * @returns {{ cancel: () => void }}
   */
  receiveJsepMessages(guid, onMessage) {
    const call = this.rtc.receiveJsepMessages({ id: { guid } });
    call.on("data", (msg) => {
      try {
        onMessage(JSON.parse(msg.jsep_msg?.message ?? msg.message ?? "{}"));
      } catch {
        /* ignore malformed */
      }
    });
    call.on("error", () => {});
    return {
      cancel: () => {
        try {
          call.cancel();
        } catch {}
      },
    };
  }
}
