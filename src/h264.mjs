// H.264 Annex-B parsing + RFC 6184 RTP packetization (sending side).
//
// The Android emulator's `screenrecord` produces a raw Annex-B byte stream
// (SPS/PPS/IDR/slices separated by 00 00 00 01 start codes). We split it into
// NAL units, cache SPS/PPS (needed for SDP `profile-level-id` and in-band
// parameter sets), and packetize each access unit into RTP payloads
// (single-NAL packets or FU-A fragmentation).

export const NAL = {
  SLICE: 1,
  IDR: 5,
  SEI: 6,
  SPS: 7,
  PPS: 8,
  AUD: 9,
  FU_A: 28,
};

const START_CODES = [0, 0, 1]; // we normalize 4-byte to 3-byte on split

/**
 * Split a raw Annex-B byte stream into NAL units (without start codes).
 * Handles 00 00 00 01 and 00 00 01, plus leading zero padding.
 */
export function splitAnnexB(buf) {
  const nals = [];
  let start = -1;
  const n = buf.length;
  let i = 0;
  while (i < n - 2) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      // A 4-byte start code (00 00 00 01) matches the 3-byte pattern at i+1;
      // then the code begins at i-1 and the previous NAL ends before it.
      const codeStart = i > 0 && buf[i - 1] === 0 ? i - 1 : i;
      if (start !== -1) {
        nals.push(buf.subarray(start, codeStart));
      }
      // data after a 3- or 4-byte start code always begins at i+3
      start = i + 3;
      i = start;
      while (i < n && buf[i] === 0) i++; // skip zero padding
      start = i;
      continue;
    }
    i++;
  }
  if (start !== -1 && start < n) {
    nals.push(buf.subarray(start, n));
  }
  return nals.filter((nal) => nal.length > 0);
}

export function nalType(nal) {
  return nal[0] & 0x1f;
}

export function isSlice(nal) {
  const t = nalType(nal);
  return t === NAL.SLICE || t === NAL.IDR;
}

/**
 * Parse enough of an SPS to build an SDP `profile-level-id`.
 * Returns null when the NAL is not an SPS.
 */
export function parseSps(nal) {
  if (nalType(nal) !== NAL.SPS || nal.length < 4) return null;
  const profileIdc = nal[1];
  const constraintFlags = nal[2];
  const levelIdc = nal[3];
  const hex = (v) => v.toString(16).padStart(2, "0");
  return {
    profileIdc,
    constraintFlags,
    levelIdc,
    profileLevelId: `${hex(profileIdc)}${hex(constraintFlags)}${hex(levelIdc)}`,
  };
}

export function findSps(nals) {
  for (const nal of nals) {
    const sps = parseSps(nal);
    if (sps) return sps;
  }
  return null;
}

export const DEFAULT_PROFILE_LEVEL_ID = "42c029"; // constrained baseline L4.1

/** Parse width/height out of a PNG's IHDR (bytes 16-23), or null. */
export function parsePngSize(buf) {
  if (buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/**
 * RFC 6184 packetizer. Produces RTP payloads (no RTP header) for one
 * access unit. Single-NAL for small units, FU-A for large ones.
 * `maxPacketSize` covers the whole RTP payload (includes FU headers).
 */
export class H264Packetizer {
  constructor({ maxPacketSize = 1200 } = {}) {
    this.maxPacketSize = maxPacketSize;
  }

  /**
   * @param {Buffer[]} nals NAL units of one access unit (SPS/PPS may precede slice)
   * @returns {Array<{payload: Buffer, marker: boolean}>}
   */
  packetizeAccessUnit(nals) {
    const packets = [];
    for (const nal of nals) {
      this.#packetizeNal(nal, packets);
    }
    if (packets.length > 0) packets[packets.length - 1].marker = true;
    return packets;
  }

  #packetizeNal(nal, packets) {
    const header = nal[0];
    const type = header & 0x1f;
    const payload = nal.subarray(1);

    if (payload.length + 1 <= this.maxPacketSize) {
      // Single NAL unit packet
      packets.push({ payload: nal, marker: false });
      return;
    }

    // FU-A fragmentation
    const fuIndicator = (header & 0xe0) | NAL.FU_A;
    const fuHeaderBase = type;
    const chunkSize = this.maxPacketSize - 2;
    const nChunks = Math.ceil(payload.length / chunkSize);
    for (let i = 0; i < nChunks; i++) {
      const chunk = payload.subarray(i * chunkSize, Math.min((i + 1) * chunkSize, payload.length));
      let fuHeader = fuHeaderBase;
      if (i === 0) fuHeader |= 0x80; // S
      if (i === nChunks - 1) fuHeader |= 0x40; // E
      const pkt = Buffer.allocUnsafe(2 + chunk.length);
      pkt[0] = fuIndicator;
      pkt[1] = fuHeader;
      chunk.copy(pkt, 2);
      packets.push({ payload: pkt, marker: false });
    }
  }
}

/** Reassemble FU-A fragments back into a NAL (used by tests). */
export function reassembleFuA(payloads) {
  let fuIndicator = null;
  let type = null;
  const chunks = [];
  for (const p of payloads) {
    fuIndicator = p[0];
    const fuHeader = p[1];
    type = fuHeader & 0x1f;
    if (fuHeader & 0x80) chunks.length = 0; // S
    chunks.push(p.subarray(2));
    if (fuHeader & 0x40) break; // E
  }
  if (fuIndicator === null) return null;
  const header = Buffer.from([(fuIndicator & 0xe0) | type]);
  return Buffer.concat([header, ...chunks]);
}
