#!/usr/bin/env node
// Launch an Android emulator headless with the gRPC endpoint enabled, and
// wait for it to boot. Usage:
//   node scripts/start-emulator.mjs [AVD] [--grpc PORT] [--window]
//   WEBMULATOR_GRPC / AVD env vars are honored.

import { EmulatorManager } from "../src/emulator-manager.mjs";
import { EmulatorClient } from "../src/emulator-client.mjs";
import { config } from "../src/config.mjs";

const args = process.argv.slice(2);
const avdArg = args.find((a) => !a.startsWith("-")) || null;
const grpcArg = args.indexOf("--grpc") > -1 ? Number(args[args.indexOf("--grpc") + 1]) : null;
const windowed = args.includes("--window");

const manager = new EmulatorManager({
  adbPath: config.adbPath,
  emulatorPath: config.emulatorPath,
  grpcPort: grpcArg || config.grpcPort,
});
const client = new EmulatorClient(`localhost:${grpcArg || config.grpcPort}`);

const avds = await manager.listAvds();
const avd = avdArg || config.avd || avds[0];
if (!avd) {
  console.error("No AVD found. Create one with Android Studio or `avdmanager`.");
  process.exit(1);
}

console.log(`Launching emulator: ${avd} (headless=${!windowed}, grpc=${grpcArg || config.grpcPort})`);
const { serial, child } = await manager.start({
  avd,
  headless: !windowed,
  grpcPort: grpcArg || config.grpcPort,
});
console.log(`Started ${serial} (pid ${child.pid}) — waiting for boot…`);

try {
  const status = await manager.waitForGrpc(client, 300000);
  console.log(`Booted. gRPC status: ${status.version} | booted=${status.booted}`);
  console.log(`Open http://localhost:${config.port} in a browser and press Connect.`);
} catch (err) {
  console.error("Boot wait failed:", err.message);
  process.exit(1);
}
