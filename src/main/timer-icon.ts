import type {TimerView} from '../shared/timer.js';

/** The menu bar icon is 18 points, drawn at twice that for sharp Retina pixels. */
export const ICON_PIXELS = 36;
/** The filled part moves in this many steps around the circle (one every 7.5 degrees). */
export const ICON_STEPS = 48;

/**
 * While a timer runs, a ring with a filled slice that empties clockwise as the time runs out, so the share left shows
 * at a glance; an empty ring when time is up. Only the alpha channel is drawn: macOS colors it as a template image to
 * match a light or dark menu bar.
 */
export function countdownPixels(share: number): Uint8Array {
  const size = ICON_PIXELS, center = size / 2, pixels = new Uint8Array(size * size * 4);
  const ring = 14.6, ringHalf = 1.45, slice = 10.4, end = Math.min(1, Math.max(0, share)) * 2 * Math.PI, samples = 4;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let covered = 0;
    for (let sy = 0; sy < samples; sy++) for (let sx = 0; sx < samples; sx++) {
      const dx = x + (sx + 0.5) / samples - center, dy = y + (sy + 0.5) / samples - center, distance = Math.hypot(dx, dy);
      // Clockwise from twelve o'clock, 0 to 2π.
      const angle = (Math.atan2(dx, -dy) + 2 * Math.PI) % (2 * Math.PI);
      if (Math.abs(distance - ring) <= ringHalf || (distance <= slice && angle < end)) covered++;
    }
    pixels[(y * size + x) * 4 + 3] = Math.round((covered / (samples * samples)) * 255);
  }
  return pixels;
}

/**
 * A stopwatch while no timer exists. Drawn with the same line weight as the ring.
 */
export function stopwatchPixels(): Uint8Array {
  const size = ICON_PIXELS, pixels = new Uint8Array(size * size * 4), samples = 4;
  const segment = (x: number, y: number, ax: number, ay: number, bx: number, by: number) => {
    const dx = bx - ax, dy = by - ay, t = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(x - ax - t * dx, y - ay - t * dy);
  };
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let covered = 0;
    for (let sy = 0; sy < samples; sy++) for (let sx = 0; sx < samples; sx++) {
      const px = x + (sx + 0.5) / samples, py = y + (sy + 0.5) / samples;
      if (Math.abs(Math.hypot(px - 18, py - 20.5) - 11.6) <= 1.45 || segment(px, py, 18, 20.5, 18, 13.5) <= 1.45
        || segment(px, py, 14.5, 4.2, 21.5, 4.2) <= 1.5 || segment(px, py, 18, 4.2, 18, 8.2) <= 1.45) covered++;
    }
    pixels[(y * size + x) * 4 + 3] = Math.round((covered / (samples * samples)) * 255);
  }
  return pixels;
}

/** A paused timer: the ring with two bars inside. */
export function pausePixels(): Uint8Array {
  const size = ICON_PIXELS, center = size / 2, pixels = new Uint8Array(size * size * 4), samples = 4;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let covered = 0;
    for (let sy = 0; sy < samples; sy++) for (let sx = 0; sx < samples; sx++) {
      const px = x + (sx + 0.5) / samples, py = y + (sy + 0.5) / samples, distance = Math.hypot(px - center, py - center);
      const bar = py >= 11 && py <= 25 && ((px >= 12.5 && px <= 16) || (px >= 20 && px <= 23.5));
      if (Math.abs(distance - 14.6) <= 1.45 || bar) covered++;
    }
    pixels[(y * size + x) * 4 + 3] = Math.round((covered / (samples * samples)) * 255);
  }
  return pixels;
}

/**
 * Which icon to show: -1 is the stopwatch (no timer), -2 the pause sign; 0 to ICON_STEPS is the circle's filled share,
 * rounded up so a sliver stays until the very end, and 0 (an empty ring beside "0m") once the time is up.
 */
export function countdownStep(view: TimerView): number {
  if (view.pausedLeft !== null) return -2;
  if (view.endsAt === null) return -1;
  if (view.ended || view.lastMs <= 0) return 0;
  const share = (view.endsAt - view.now) / view.lastMs;
  return Math.min(ICON_STEPS, Math.max(0, Math.ceil(share * ICON_STEPS)));
}

