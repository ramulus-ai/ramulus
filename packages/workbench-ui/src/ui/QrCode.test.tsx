import { encodeHostInvitation } from "@ramulus/client";
import type { HostInvitation } from "@ramulus/core";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { alignmentPatternPositions, encodeQrMatrix, QrCode, type QrEccLevel, type QrMatrix } from "./QrCode.tsx";

afterEach(() => cleanup());

const VERIFY_ECC_PER_BLOCK: Record<QrEccLevel, readonly number[]> = {
  L: [
    -1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30,
    30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
  M: [
    -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28,
    28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  ],
};

const VERIFY_NUM_BLOCKS: Record<QrEccLevel, readonly number[]> = {
  L: [
    -1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19,
    19, 20, 21, 22, 24, 25,
  ],
  M: [
    -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31,
    33, 35, 37, 38, 40, 43, 45, 47, 49,
  ],
};

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function bchRemainder(bits: number, poly: number, dataBits: number, totalBits: number): number {
  const parityBits = totalBits - dataBits;
  let rem = bits;
  for (let i = totalBits - 1; i >= parityBits; i--) {
    if ((rem >>> i) & 1) {
      rem ^= poly << (i - parityBits);
    }
  }
  return rem;
}

function decodeAndVerifyQr(qr: QrMatrix): { decoded: string; ecc: QrEccLevel; version: number } {
  const { version, size, modules } = qr;
  expect(size).toBe(17 + version * 4);
  expect(modules).toHaveLength(size);

  const isFunc = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const at = (r: number, c: number) => Boolean(modules[r]?.[c]);
  const markFn = (r: number, c: number) => {
    if (r >= 0 && r < size && c >= 0 && c < size) isFunc[r]![c] = true;
  };

  // Finders + separators
  const checkFinder = (cr: number, cc: number) => {
    for (let dr = -4; dr <= 4; dr++) {
      for (let dc = -4; dc <= 4; dc++) {
        const r = cr + dr;
        const c = cc + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        expect(at(r, c)).toBe(dist !== 2 && dist !== 4);
        markFn(r, c);
      }
    }
  };
  checkFinder(3, 3);
  checkFinder(3, size - 4);
  checkFinder(size - 4, 3);

  // Timing
  for (let i = 8; i < size - 8; i++) {
    expect(at(6, i)).toBe(i % 2 === 0);
    expect(at(i, 6)).toBe(i % 2 === 0);
  }
  for (let i = 0; i < size; i++) {
    markFn(6, i);
    markFn(i, 6);
  }

  // Alignment patterns
  const align = alignmentPatternPositions(version);
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) continue;
      const cr = align[i]!;
      const cc = align[j]!;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          expect(at(cr + dr, cc + dc)).toBe(Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
          markFn(cr + dr, cc + dc);
        }
      }
    }
  }

  // Dark module
  expect(at(4 * version + 9, 8)).toBe(true);
  markFn(4 * version + 9, 8);

  // Format information (both copies)
  let fmt1 = 0;
  for (let i = 0; i <= 5; i++) {
    fmt1 |= (at(i, 8) ? 1 : 0) << i;
    markFn(i, 8);
  }
  fmt1 |= (at(7, 8) ? 1 : 0) << 6;
  markFn(7, 8);
  fmt1 |= (at(8, 8) ? 1 : 0) << 7;
  markFn(8, 8);
  fmt1 |= (at(8, 7) ? 1 : 0) << 8;
  markFn(8, 7);
  for (let i = 9; i < 15; i++) {
    fmt1 |= (at(8, 14 - i) ? 1 : 0) << i;
    markFn(8, 14 - i);
  }

  let fmt2 = 0;
  for (let i = 0; i < 8; i++) {
    fmt2 |= (at(8, size - 1 - i) ? 1 : 0) << i;
    markFn(8, size - 1 - i);
  }
  for (let i = 8; i < 15; i++) {
    fmt2 |= (at(size - 15 + i, 8) ? 1 : 0) << i;
    markFn(size - 15 + i, 8);
  }

  expect(fmt1).toBe(fmt2);
  const unmaskedFmt = fmt1 ^ 0x5412;
  expect(bchRemainder(unmaskedFmt, 0x537, 5, 15)).toBe(0);
  const eccBits = (unmaskedFmt >>> 13) & 0b11;
  const decodedEcc: QrEccLevel = eccBits === 0b01 ? "L" : "M";
  expect(eccBits === 0b00 || eccBits === 0b01).toBe(true);
  expect(decodedEcc).toBe(qr.ecc);
  const decodedMask = (unmaskedFmt >>> 10) & 0b111;
  expect(decodedMask).toBe(qr.mask);

  // Version information (version >= 7)
  if (version >= 7) {
    let vTopRight = 0;
    let vBottomLeft = 0;
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      vTopRight |= (at(b, a) ? 1 : 0) << i;
      vBottomLeft |= (at(a, b) ? 1 : 0) << i;
      markFn(b, a);
      markFn(a, b);
    }
    expect(vTopRight).toBe(vBottomLeft);
    expect(bchRemainder(vTopRight, 0x1f25, 6, 18)).toBe(0);
    expect(vTopRight >>> 12).toBe(version);
  }

  // Unmask & read zigzag bits
  const maskBit = (r: number, c: number): boolean => {
    switch (decodedMask) {
      case 0:
        return (r + c) % 2 === 0;
      case 1:
        return r % 2 === 0;
      case 2:
        return c % 3 === 0;
      case 3:
        return (r + c) % 3 === 0;
      case 4:
        return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5:
        return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6:
        return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7:
        return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default:
        return false;
    }
  };

  const bits: number[] = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r]?.[c]) continue;
        bits.push(at(r, c) !== maskBit(r, c) ? 1 : 0);
      }
    }
    upward = !upward;
  }

  const totalCw = Math.floor(bits.length / 8);
  const codewords: number[] = [];
  for (let i = 0; i < totalCw; i++) {
    let cw = 0;
    for (let b = 0; b < 8; b++) cw = (cw << 1) | (bits[i * 8 + b] ?? 0);
    codewords.push(cw);
  }

  // De-interleave & verify every Reed-Solomon block syndrome is 0
  const numBlocks = VERIFY_NUM_BLOCKS[decodedEcc][version] ?? 1;
  const ecPerBlock = VERIFY_ECC_PER_BLOCK[decodedEcc][version] ?? 10;
  const numShort = numBlocks - (totalCw % numBlocks);
  const shortTotal = Math.floor(totalCw / numBlocks);
  const shortData = shortTotal - ecPerBlock;
  const maxData = shortData + (numShort < numBlocks ? 1 : 0);

  const dataBlocks: number[][] = Array.from({ length: numBlocks }, () => []);
  const eccBlocks: number[][] = Array.from({ length: numBlocks }, () => []);
  let idx = 0;
  for (let i = 0; i < maxData; i++) {
    for (let b = 0; b < numBlocks; b++) {
      if (i === shortData && b < numShort) continue;
      dataBlocks[b]!.push(codewords[idx++]!);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (let b = 0; b < numBlocks; b++) {
      eccBlocks[b]!.push(codewords[idx++]!);
    }
  }

  for (let b = 0; b < numBlocks; b++) {
    const fullBlock = [...dataBlocks[b]!, ...eccBlocks[b]!];
    let root = 1;
    for (let s = 0; s < ecPerBlock; s++) {
      let evalVal = 0;
      for (const coef of fullBlock) {
        evalVal = gfMul(evalVal, root) ^ coef;
      }
      expect(evalVal).toBe(0);
      root = gfMul(root, 0x02);
    }
  }

  // Decode Byte-mode payload
  const dataBits: number[] = [];
  for (const block of dataBlocks) {
    for (const cw of block) {
      for (let bit = 7; bit >= 0; bit--) dataBits.push((cw >>> bit) & 1);
    }
  }
  let pos = 0;
  const readBits = (n: number) => {
    let val = 0;
    for (let i = 0; i < n; i++) val = (val << 1) | (dataBits[pos++] ?? 0);
    return val;
  };
  expect(readBits(4)).toBe(0b0100);
  const byteLen = readBits(version <= 9 ? 8 : 16);
  const out = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) out[i] = readBits(8);
  return { decoded: new TextDecoder().decode(out), ecc: decodedEcc, version };
}

describe("QrCode Versions 1-40 (ECC Level M & L)", () => {
  it("computes ISO/IEC 18004 Annex E alignment pattern coordinates for Versions 1..40 including Version 32 special case", () => {
    expect(alignmentPatternPositions(1)).toEqual([]);
    expect(alignmentPatternPositions(2)).toEqual([6, 18]);
    expect(alignmentPatternPositions(7)).toEqual([6, 22, 38]);
    expect(alignmentPatternPositions(20)).toEqual([6, 34, 62, 90]);
    expect(alignmentPatternPositions(21)).toEqual([6, 28, 50, 72, 94]);
    expect(alignmentPatternPositions(28)).toEqual([6, 26, 50, 74, 98, 122]);
    // ISO/IEC 18004 special case: Version 32 uses step 26 instead of 28
    expect(alignmentPatternPositions(32)).toEqual([6, 34, 60, 86, 112, 138]);
    expect(alignmentPatternPositions(35)).toEqual([6, 30, 54, 78, 102, 126, 150]);
    expect(alignmentPatternPositions(40)).toEqual([6, 30, 58, 86, 114, 142, 170]);

    for (let v = 2; v <= 40; v++) {
      const coords = alignmentPatternPositions(v);
      const expectedCount = Math.floor(v / 7) + 2;
      expect(coords).toHaveLength(expectedCount);
      expect(coords[0]).toBe(6);
      expect(coords.at(-1)).toBe(17 + v * 4 - 7);
      for (let i = 1; i < coords.length; i++) {
        expect(coords[i]!).toBeGreaterThan(coords[i - 1]!);
      }
    }
  });

  it("encodes 850-byte and 1,200-byte multi-route HostInvitation payloads without overflowing and decodes with zero RS syndrome", () => {
    const multiRouteInvite: HostInvitation = {
      id: "inv_multi_route_production_0123456789abcdef",
      code: "A".repeat(43),
      hostId: "host_mac_studio_production_0123456789",
      dataEpoch: "epoch_2026_12_02_0123456789",
      publicKey: "M".repeat(64),
      routes: [
        { kind: "lan", origin: "https://mac-studio-workstation.local:4317" },
        { kind: "tailscale", origin: "https://mac-studio-workstation.tailnet-alpha-9988.ts.net:4317" },
        {
          kind: "relay",
          origin: "wss://relay-us-west-1.ramulus.example.com/v1/tunnel/session",
          hostPublicKey: "K".repeat(86),
          accessToken: "R".repeat(86),
        },
      ],
      expiresAt: 1_900_000_000_000,
    };

    const realToken = encodeHostInvitation(multiRouteInvite);
    expect(realToken.length).toBeGreaterThan(700);

    const realQr = encodeQrMatrix(realToken);
    expect(realQr.ecc).toBe("L");
    expect(realQr.version).toBeGreaterThanOrEqual(18);
    expect(realQr.version).toBeLessThanOrEqual(40);
    expect(decodeAndVerifyQr(realQr).decoded).toBe(realToken);

    const payload850 = `ramulus-invite:${"X".repeat(835)}`;
    expect(payload850.length).toBe(850);
    const qr850 = encodeQrMatrix(payload850);
    expect(qr850.ecc).toBe("L");
    expect(qr850.version).toBe(20);
    expect(decodeAndVerifyQr(qr850).decoded).toBe(payload850);

    const payload1200 = `ramulus-invite:${"Y".repeat(1185)}`;
    expect(payload1200.length).toBe(1200);
    const qr1200 = encodeQrMatrix(payload1200);
    expect(qr1200.ecc).toBe("L");
    expect(qr1200.version).toBe(25);
    expect(decodeAndVerifyQr(qr1200).decoded).toBe(payload1200);

    // Explicitly exercise Version 32 alignment pattern & BCH version info in full round-trip decode!
    const payloadV32 = "Z".repeat(1900);
    const qrV32 = encodeQrMatrix(payloadV32);
    expect(qrV32.version).toBe(32);
    expect(qrV32.ecc).toBe("L");
    expect(decodeAndVerifyQr(qrV32).decoded).toBe(payloadV32);
  });

  it("uses Level M up to 666B, Level L up to 2,953B (V40-L), and overflows cleanly above 2,953B", () => {
    const exact666 = "M".repeat(666);
    const qr666 = encodeQrMatrix(exact666);
    expect(qr666.version).toBe(20);
    expect(qr666.ecc).toBe("M");
    expect(decodeAndVerifyQr(qr666).decoded).toBe(exact666);

    const exact667 = "L".repeat(667);
    const qr667 = encodeQrMatrix(exact667);
    expect(qr667.version).toBe(18);
    expect(qr667.ecc).toBe("L");
    expect(decodeAndVerifyQr(qr667).decoded).toBe(exact667);

    const exactMax = "Q".repeat(2953);
    const qrMax = encodeQrMatrix(exactMax);
    expect(qrMax.version).toBe(40);
    expect(qrMax.ecc).toBe("L");
    expect(decodeAndVerifyQr(qrMax).decoded).toBe(exactMax);

    expect(() => encodeQrMatrix("Q".repeat(2954))).toThrow(RangeError);
  });

  it("renders non-empty SVG paths with data-qr-ecc for 850B+ invitations and sets data-qr-overflow only past 2,953B", () => {
    const payload900 = `ramulus-invite:${"A".repeat(885)}`;
    const { rerender } = render(<QrCode value={payload900} label="Large invite QR" size={200} />);

    const svg = screen.getByRole("img", { name: "Large invite QR" });
    expect(svg.getAttribute("data-qr-overflow")).toBeNull();
    expect(svg.getAttribute("data-qr-ecc")).toBe("L");
    expect(Number(svg.getAttribute("data-qr-version"))).toBeGreaterThanOrEqual(21);
    const path = svg.querySelector("path");
    expect(path).toBeTruthy();
    expect((path?.getAttribute("d") ?? "").length).toBeGreaterThan(200);

    rerender(<QrCode value={"B".repeat(3000)} label="Overflow QR" size={200} />);
    const overflowSvg = screen.getByRole("img", { name: "Overflow QR" });
    expect(overflowSvg.getAttribute("data-qr-overflow")).toBe("true");
  });
});
