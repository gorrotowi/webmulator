# WebMulator

Stream Android emulator **and iOS Simulator** screens to a web browser over
**WebRTC**, with gRPC (Android) / WebDriverAgent (iOS) control planes. Tested
against real Android emulators (API 36) and Xcode simulators (iOS 18/26).

```
┌────────────┐   WebRTC (H.264 RTP)   ┌──────────────────────┐
│  Browser   │ ◄────────────────────► │  Node relay server   │
│  <video>   │                        │  (werift WebRTC)     │
│  touch/key │                        │                      │
└─────┬──────┘                        └──────────┬───────────┘
      │  WS signaling + control                  │ control plane
      ▼                                          ▼
  JSON messages                     ┌──────────────────────┐
                                    │  Android emulator    │  gRPC (EmulatorController)
                                    │  or iOS Simulator    │  WebDriverAgent (REST)
                                    └──────────────────────┘
```

Two streaming modes, auto-detected:

- **relay** (default, works everywhere): this process is the WebRTC peer that
  sends frames to the browser. Frames come from `adb exec-out screenrecord`
  (the guest MediaCodec encoder produces Annex-B H.264), which we split,
  packetize (RFC 6184) and send over WebRTC using [werift](https://github.com/w-okada/werift)
  (pure-JS WebRTC — no native builds).
- **native** (Linux emulator builds only): the emulator has its own WebRTC
  module (`android.emulation.control.Rtc` gRPC service). The browser peers
  directly with the emulator; this server only relays JSEP signaling.

The **control plane is gRPC** in both modes: touch/key/mouse injection,
battery, status and screenshots go through the emulator's
`EmulatorController` service.

> Note: official Android emulator builds ship the WebRTC media module only on
> Linux. On macOS/Windows the emulator still serves gRPC control, so WebMulator
> automatically uses **relay** mode there.

## iOS Simulator support

The iOS Simulator has no built-in gRPC service and no screenrecord-to-stdout,
so WebMulator uses:

- **Video**: `xcrun simctl io <udid> screenshot` polled at ~5 fps, encoded in
  batches by ffmpeg libx264 into the same Annex-B H.264 stream (the same
  source class as the Android XR fallback). No permissions required.
- **Control**: [WebDriverAgent](https://github.com/appium/WebDriverAgent)
  (Appium's HTTP control plane) — taps, swipes, hardware buttons (home/
  lock/volume), text entry. Device ops (boot/shutdown/screenshot) go through
  `simctl`.
- **Discovery**: booted sims appear in the same single device list; shutdown
  sims are `tap to launch` (boot via `simctl`). WDA is auto-detected on
  `localhost:8100`.

One-time WDA setup (builds the runner and launches it on a booted sim):

```sh
./scripts/setup-wda.sh "iPhone 16 Pro"
```

iPhone/iPad simulators are shown by default; watches and Vision Pro are
hidden (different interaction models).

## Selecting between emulators

The **Device list** is a single tap-to-select list of every available device —
no separate selectors:

- **Running emulators** show a status dot, AVD name, serial and gRPC port.
  Tap one to select it (highlighted); if you're already streaming, the app
  reconnects to it automatically. Emulators without an open gRPC endpoint are
  shown dimmed with a *no gRPC* tag.
- **Stopped AVDs** appear with a *tap to launch* tag: tapping boots them
  headless (each managed emulator gets its own gRPC port) and selects them
  once ready.

Each emulator needs an **open, unauthenticated gRPC endpoint** to be
controllable. Emulators started from the app are launched with `-grpc` and
assigned unique ports so several can run and be selected independently.
Emulators launched elsewhere are detected by probing localhost ports and
matching the reported AVD against `adb emu avd name`.

The screen is woken automatically before recording (screenrecord fails with
`INVALID_LAYER_STACK` when the guest display has slept) and re-woken if it
sleeps mid-stream.

## Quick start

```sh
npm install

# 1. Boot an emulator headless with gRPC enabled (picks your first AVD):
npm run emulator:start -- Pixel_9        # or any AVD name; omit to auto-pick

# 2. Start the web app:
npm start                                 # http://localhost:8080

# 3. Open http://localhost:8080 in Chrome, press Connect, drive the device.
```

You can also boot the emulator from the web UI (AVD dropdown → *Start AVD*).

## Architecture

### `src/server.mjs` — HTTP + WebSocket hub
- Serves the web app (`public/`) and a REST API.
- `/ws` WebSocket: JSEP signaling relay + input forwarding.
- REST: `/api/status`, `/api/avds`, `/api/emulator/start`, `/api/emulator/stop`,
  `/api/screenshot`.

### `src/emulator-client.mjs` — gRPC client
- `EmulatorController`: `getStatus`, `getBattery`, `sendTouch`, `sendKey`,
  `sendMouse`, `getScreenshot`.
- `Rtc` (native mode): `requestRtcStream`, `sendJsepMessage`,
  `receiveJsepMessages` + a probe that detects whether the service exists.

### `src/screenrecord.mjs` — frame source
- Spawns `adb exec-out screenrecord --output-format=h264`, splits the Annex-B
  stream into NAL units, attaches SPS/PPS to the next slice, caches parameter
  sets, auto-restarts (screenrecord has a 30 min limit), and exposes
  `waitForSps()` so SDP can advertise the real `profile-level-id`.

### `src/screencap-source.mjs` + `src/adaptive-source.mjs` — fallback source
- Some displays cannot be captured by `screenrecord` — the **Android XR
  headset** marks its display `FLAG_SECURE`, so the guest encoder has nothing
  to record. `AdaptiveSource` starts with `screenrecord` and automatically
  switches to `ScreenCapSource` when no frames arrive: it polls
  `adb exec-out screencap -p` (PNG) and encodes batches with ffmpeg libx264
  into the same Annex-B stream. RTP timestamps are paced by each frame's
  *capture* time so the bursts stay smooth. Requires `ffmpeg` on the host.

### `src/webrtc-sender.mjs` — relay-mode WebRTC peer (werift)
- Answers the browser's offer (H.264 sendonly), trickles ICE, queues RTP until
  DTLS is up, paces RTP timestamps by wall clock, handles PLI by requesting a
  fresh keyframe.

### `src/h264.mjs` — H.264 toolbox
- `splitAnnexB`, SPS parsing (`profile-level-id`), RFC 6184 packetizer
  (single-NAL + FU-A), FU-A reassembly (used by tests).

### `public/` — browser client
- Vanilla JS WebRTC client: offer/answer over the WS, renders into `<video>`,
  forwards pointer + keyboard input, WebRTC `getStats()` overlay
  (FPS / bitrate / resolution / RTT / jitter), emulator management UI,
  live server log panel.
- **Mobile friendly**: bottom-sheet settings panel (☰ button), 48px touch
  targets, `touch-action: none` on the video so drags go to the device,
  safe-area insets for notched phones.
- Switching emulator while connected auto-reconnects to the new device.

## Configuration (env vars)

| Variable | Default | Description |
| --- | --- | --- |
| `WEBMULATOR_PORT` | `8080` | Web server port |
| `EMULATOR_GRPC` | `localhost:8554` | Emulator gRPC endpoint |
| `WEBMULATOR_MODE` | `auto` | `auto` \| `relay` \| `native` |
| `AVD` | first available | AVD to auto-start |
| `ADB_SERIAL` | auto-detect | adb serial of the emulator |
| `STREAM_WIDTH` / `STREAM_HEIGHT` | `540` / `1200` | screenrecord size |
| `STREAM_FPS` | `30` | display for pacing (screenrecord ignores it on API 36) |
| `STREAM_BITRATE` | `8000000` | screenrecord bit rate |
| `FFMPEG_PATH` | `ffmpeg` | encoder used by the screencap fallback (XR etc.) |
| `ANDROID_SDK_ROOT` | auto | where `platform-tools/adb` lives |

## Tests

Requires a booted emulator with `-grpc` (they skip otherwise).

```sh
npm test
```

- `test/h264.test.mjs` — NAL splitting, SPS parsing, RFC 6184 packetization.
- `test/grpc.test.mjs` — gRPC control plane: status, battery, screenshot (PNG),
  key injection, native-RTC probe.
- `test/signaling.test.mjs` — full relay pipeline **without a browser**: a
  werift test peer performs the real offer/answer/ICE dance and verifies RTP
  carrying SPS + slices arrives (screenrecord → split → packetize → WebRTC).
- `test/browser.test.mjs` — **real Chrome** (headless, driven over CDP)
  connects to the web app, negotiates WebRTC and decodes the emulator screen,
  asserting decoded frames in `getStats()`. Skips if Chrome is not installed.
  The same file also runs a **mobile viewport test** (390×844, touch
  emulation) covering the settings sheet, touch-sized chips and touch input.
  Run the suite with `--test-concurrency=1` (the tests share one emulator;
  parallel runs starve each other's `screenrecord`).
- `test/ios.test.mjs` — iOS Simulator: `simctl` management + screenshot,
  end-to-end H.264 over WebRTC via the server, and a WDA control round-trip
  (tap changes the screen). Skips without a booted simulator / WDA.

## Notes & gotchas learned the hard way

- **`screenrecord` only encodes changed pixels.** A static screen yields no
  frames — the browser shows the last decoded frame (like scrcpy). The moment
  you touch the screen, frames flow.
- **Zombie `screenrecord`s starve the stream.** If a previous session died
  uncleanly, guest-side `screenrecord` processes keep running and compete for
  the display encoder. Clean up with
  `adb shell pkill -f screenrecord`.
- **Android 16 dropped `screenrecord --fps`.** We pace RTP timestamps by the
  frames' capture times instead of assuming a fixed frame rate.
- **A sleeping display breaks screenrecord** (`INVALID_LAYER_STACK`). The
  server wakes the guest (`svc power stayon true` + `KEYCODE_WAKEUP` +
  `wm dismiss-keyguard`) before recording and on failure.
- **Secure displays (Android XR) can't be screenrecorded** — the source
  auto-falls back to `screencap` + ffmpeg.
- **The macOS emulator has no WebRTC module** (Linux-only), hence relay mode.
- SPS/PPS are injected in-band before every IDR so a browser that joins
  mid-stream can decode.
- Input coordinates are in **display pixels** (e.g. 1080×2400), reported by
  the server; the browser maps pointer events onto them. The XR headset
  reports its 2560×2558 panel.
- Input key events use an `eventType` field (`down`/`up`/`press`) — sending
  a second `type` key in the payload would overwrite the message type.
