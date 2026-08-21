// Environment/config helpers. Everything can be overridden via env vars:
//   WEBMULATOR_PORT, EMULATOR_GRPC, ADB_SERIAL, AVD, WEBMULATOR_MODE,
//   STREAM_WIDTH, STREAM_HEIGHT, STREAM_FPS, STREAM_BITRATE, ANDROID_SDK_ROOT

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

function defaultSdkRoot() {
  const candidates = [];
  if (process.env.ANDROID_SDK_ROOT) candidates.push(process.env.ANDROID_SDK_ROOT);
  if (process.env.ANDROID_HOME) candidates.push(process.env.ANDROID_HOME);
  candidates.push(
    path.join(os.homedir(), "Library", "Android", "sdk"), // macOS
    path.join(os.homedir(), "Android", "Sdk"), // Linux
    path.join(process.env.LOCALAPPDATA || "", "Android", "Sdk") // Windows
  );
  for (const c of candidates) {
    if (c && fs.existsSync(path.join(c, "platform-tools", "adb"))) return c;
  }
  return candidates[0];
}

const sdkRoot = defaultSdkRoot();

export const config = {
  port: Number(process.env.WEBMULATOR_PORT || 8080),
  grpcAddress: process.env.EMULATOR_GRPC || "localhost:8554",
  grpcPort: Number((process.env.EMULATOR_GRPC || "localhost:8554").split(":").pop()),
  mode: process.env.WEBMULATOR_MODE || "auto", // auto | relay | native
  avd: process.env.AVD || null,
  adbSerial: process.env.ADB_SERIAL || null,
  sdkRoot,
  adbPath: process.env.ADB_BIN || path.join(sdkRoot, "platform-tools", "adb"),
  emulatorPath: process.env.EMULATOR_BIN || path.join(sdkRoot, "emulator", "emulator"),
  ffmpegPath: process.env.FFMPEG_PATH || "ffmpeg",
  stream: {
    width: Number(process.env.STREAM_WIDTH || 540),
    height: Number(process.env.STREAM_HEIGHT || 1200),
    fps: Number(process.env.STREAM_FPS || 30),
    bitrate: Number(process.env.STREAM_BITRATE || 8_000_000),
  },
};
