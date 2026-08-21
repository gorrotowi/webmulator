import { test } from "node:test";
import assert from "node:assert/strict";
import {
  splitAnnexB,
  parseSps,
  findSps,
  nalType,
  isSlice,
  H264Packetizer,
  reassembleFuA,
  NAL,
} from "../src/h264.mjs";

// Minimal synthetic SPS (type 7): profile 0x42 (baseline), constraints 0xc0,
// level 0x29 -> profile-level-id 42c029
const SPS = Buffer.from([0x67, 0x42, 0xc0, 0x29, 0x8d, 0x68, 0x08]);
const PPS = Buffer.from([0x68, 0xce, 0x01, 0xa8]);
const IDR = Buffer.from([0x65, 0xb8, 0x04, 0x05, 0x9f]);

test("splitAnnexB handles 4-byte and 3-byte start codes", () => {
  const stream = Buffer.concat([
    Buffer.from([0, 0, 0, 1]),
    SPS,
    Buffer.from([0, 0, 1]),
    PPS,
    Buffer.from([0, 0, 0, 1]),
    IDR,
  ]);
  const nals = splitAnnexB(stream);
  assert.equal(nals.length, 3);
  assert.deepEqual(nals[0], SPS);
  assert.deepEqual(nals[1], PPS);
  assert.deepEqual(nals[2], IDR);
});

test("splitAnnexB handles leading padding and trailing partial data", () => {
  const stream = Buffer.concat([
    Buffer.from([0, 0, 0, 0, 0, 1]),
    SPS,
    Buffer.from([0, 0, 1]),
    PPS.subarray(0, 2), // truncated
  ]);
  const nals = splitAnnexB(stream);
  assert.equal(nals.length, 2);
  assert.deepEqual(nals[1], PPS.subarray(0, 2));
});

test("parseSps extracts profile-level-id", () => {
  const sps = parseSps(SPS);
  assert.equal(sps.profileLevelId, "42c029");
  assert.equal(parseSps(PPS), null);
  assert.equal(findSps([PPS, SPS]).profileLevelId, "42c029");
});

test("nal classification", () => {
  assert.equal(nalType(SPS), NAL.SPS);
  assert.equal(nalType(PPS), NAL.PPS);
  assert.equal(nalType(IDR), NAL.IDR);
  assert.equal(isSlice(IDR), true);
  assert.equal(isSlice(SPS), false);
});

test("single-NAL packetization for small access unit", () => {
  const p = new H264Packetizer({ maxPacketSize: 1200 });
  const packets = p.packetizeAccessUnit([SPS, PPS, IDR]);
  assert.equal(packets.length, 3);
  assert.deepEqual(packets[0].payload, SPS);
  assert.deepEqual(packets[1].payload, PPS);
  assert.deepEqual(packets[2].payload, IDR);
  assert.equal(packets[2].marker, true);
  assert.equal(packets[0].marker, false);
});

test("large NAL is fragmented with FU-A and reassembles losslessly", () => {
  const big = Buffer.concat([Buffer.from([0x65]), Buffer.alloc(5000, 0xab)]);
  const p = new H264Packetizer({ maxPacketSize: 1200 });
  const packets = p.packetizeAccessUnit([big]);
  assert.ok(packets.length >= 4, `expected >=4 FU-A packets, got ${packets.length}`);
  // every FU-A packet has indicator 0x7c (nri=3, type=28)
  for (const { payload } of packets) {
    assert.equal(payload[0] & 0x1f, NAL.FU_A);
  }
  assert.equal(packets[packets.length - 1].marker, true);
  // first has S bit, last has E bit
  assert.ok(packets[0].payload[1] & 0x80);
  assert.ok(packets[packets.length - 1].payload[1] & 0x40);
  const reassembled = reassembleFuA(packets.map((x) => x.payload));
  assert.deepEqual(reassembled, big);
});

test("mixed small + large NALs keep ordering and single marker", () => {
  const big = Buffer.concat([Buffer.from([0x65]), Buffer.alloc(3000, 0x11)]);
  const p = new H264Packetizer({ maxPacketSize: 1000 });
  const packets = p.packetizeAccessUnit([SPS, PPS, big]);
  assert.deepEqual(packets[0].payload, SPS);
  assert.deepEqual(packets[1].payload, PPS);
  const markers = packets.filter((x) => x.marker);
  assert.equal(markers.length, 1);
});
