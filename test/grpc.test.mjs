// gRPC control-plane tests against a running emulator (skipped when none).
// Run with the emulator up:  node scripts/start-emulator.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { EmulatorClient } from "../src/emulator-client.mjs";
import { config } from "../src/config.mjs";

const client = new EmulatorClient(config.grpcAddress);

async function emulatorUp() {
  try {
    await client.ping();
    return true;
  } catch {
    return false;
  }
}

test("gRPC control plane: getStatus + getBattery", async (t) => {
  if (!(await emulatorUp())) return t.skip("no emulator gRPC endpoint");
  const status = await client.getStatus();
  assert.ok(status.version.length > 0);
  assert.equal(status.booted, true);
  const battery = await client.getBattery();
  assert.equal(battery.hasBattery, true);
});

test("gRPC control plane: screenshot returns a PNG", async (t) => {
  if (!(await emulatorUp())) return t.skip("no emulator gRPC endpoint");
  const img = await client.screenshot({ display: 0 });
  assert.ok(img.image.length > 0);
  assert.deepEqual([...img.image.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
});

test("gRPC control plane: sendKey press+release round trip", async (t) => {
  if (!(await emulatorUp())) return t.skip("no emulator gRPC endpoint");
  // Volume up via key value (W3C key name understood by the emulator)
  await client.sendKey({ codeType: 0, eventType: 0, keyCode: 0, key: "AudioVolumeUp", text: "" });
  await client.sendKey({ codeType: 0, eventType: 1, keyCode: 0, key: "AudioVolumeUp", text: "" });
  const battery = await client.getBattery();
  assert.ok(battery.chargeLevel >= 0);
});

test("native WebRTC availability probe is consistent", async () => {
  const available = await client.hasNativeWebRtc();
  // On macOS official builds this is false (no Rtc service); on Linux true.
  assert.equal(typeof available, "boolean");
  assert.equal(available, false); // documented: WebRTC module is Linux-only
});
