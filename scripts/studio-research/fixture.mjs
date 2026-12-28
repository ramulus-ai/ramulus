// All media is generated here. No file, device, project or provider input.
export const width = 160;
export const height = 90;
export const fps = 30;
export const frameCount = 180;
export const frameMs = (index) => Math.round((index * 1000) / fps);

export function rect(x, y, w, h) {
  const left = Math.max(0, x);
  const top = Math.max(0, y);
  const right = Math.min(width, x + w);
  const bottom = Math.min(height, y + h);
  return right > left && bottom > top ? { x: left, y: top, w: right - left, h: bottom - top } : null;
}

export function paint(pixels, box, value) {
  if (!box) return;
  for (let y = box.y; y < box.y + box.h; y++) {
    const start = width * y + box.x;
    pixels.fill(value, start, start + box.w);
  }
}

// Synthetic eight-digit form value. Labels cover the field, including whitespace.
const glyphs = ["75557", "26227", "71747", "71717", "55711", "74717", "74757", "71111", "75757", "75717"];
function form(index) {
  const screen = Buffer.alloc(width * height, 110);
  const scrolling = index < 60;
  const x = scrolling ? 20 : 8 + Math.abs(((index - 60) % 80) - 40) * 2;
  const y = scrolling ? 60 - index : 26 + Math.floor((index - 60) / 15) * 3;
  paint(screen, rect(x - 5, y - 6, 68, 20), 190);
  paint(screen, rect(x - 5, y - 6, 68, 3), 125);
  paint(screen, rect(x, y, 31, 7), 212);
  const text = index >= 8 && index < 170 ? rect(x, y, 31, 7) : null;
  const dim = (index >= 34 && index < 36) || (index >= 88 && index < 94);
  if (text) {
    for (let digit = 0; digit < 8; digit++) {
      const glyph = glyphs[(index + digit) % 10];
      for (let row = 0; row < glyph.length; row++) {
        for (let col = 0; col < 3; col++) {
          if (Number(glyph[row]) & (4 >> col)) screen[(y + row + 1) * width + x + digit * 4 + col] = dim ? 82 : 22;
        }
      }
    }
  }
  // A dark icon confuses the detector. The bright action button is public.
  if (index < 5 || (index >= 104 && index < 110)) paint(screen, rect(142, 20, 6, 6), 20);
  const button = rect(index < 90 ? 12 : 124, 75, 22, 10);
  paint(screen, button, 246);
  return { screen, scene: scrolling ? "scroll" : "move", text, button };
}

function portrait(index) {
  const camera = Buffer.alloc(width * height, 90);
  const cx = index < 97 ? (index - 14) * 2 : 169 - (index - 97) * 3;
  const cy = 30 + Math.floor(index / 12);
  const face = rect(cx - 8, cy - 8, 17, 17);
  paint(camera, rect(cx - 11, cy + 9, 23, 34), 135);
  const dim = (index >= 44 && index < 46) || (index >= 128 && index < 135);
  for (let row = -8; row <= 8; row++) {
    const r = Math.floor(Math.sqrt(64 - row * row));
    paint(camera, rect(cx - r, cy + row, r * 2 + 1, 1), dim ? 178 : 228);
  }
  for (const dx of [-4, 2]) paint(camera, rect(cx + dx, cy - 2, 2, 2), 37);
  paint(camera, rect(cx - 2, cy + 3, 5, 1), 37);
  if (index >= 152 && index < 170) paint(camera, rect(110, 20, 12, 12), 225);
  return { camera, face };
}

export function sample(index) {
  const { screen, ...labels } = form(index);
  const { camera, face } = portrait(index);
  const silent = (index >= 30 && index < 60) || (index >= 116 && index < 146);
  // PCM16 at 48 kHz. Include loud incidental noise, quiet activity and a lost input.
  const level = silent ? 0 : index >= 80 && index < 87 ? 60 : 3000;
  const pcm = index === 100 ? null : new Int16Array(48000 / fps);
  if (pcm) {
    for (let i = 0; i < pcm.length; i++) {
      pcm[i] = (i % 96 < 48 ? 1 : -1) * level + (index === 50 && i < 80 ? 6000 : 0);
    }
  }
  return {
    index,
    screen,
    camera,
    pcm,
    label: { fromMs: frameMs(index), toMs: frameMs(index + 1), ...labels, face, silent, audioMissing: !pcm },
  };
}

export function pgm(pixels, w = width, h = height) {
  if (pixels.length !== w * h) throw Error("invalid_raster");
  return Buffer.concat([Buffer.from(`P5\n${w} ${h}\n255\n`), pixels]);
}
