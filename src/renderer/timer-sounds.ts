/**
 * The menu bar timer's sounds, made in code (no sound files). A quiet click like a keyboard key for every step when the
 * time is moved, a short rising sound on Start, and the alarm: the same alarm 10 or 5 minutes before the end and at the
 * end, until it is silenced or for at most a minute. No sound for opening or hovering. Stop has the Start sound going
 * down.
 */
export type AlarmSound = 'classic' | 'digital' | 'chime' | 'rising' | 'pulse';
export const ALARM_SOUNDS: readonly AlarmSound[] = ['classic', 'digital', 'chime', 'rising', 'pulse'];
/** The alarm sound. */
export const ALARM_SOUND: AlarmSound = 'digital';
export type ClickSound = 'macbook' | 'mechanical' | 'soft' | 'short';
export const CLICK_SOUNDS: readonly ClickSound[] = ['macbook', 'mechanical', 'soft', 'short'];
/** The click in use. */
export const CLICK_SOUND: ClickSound = 'macbook';
export const ALARM_MAX_MS = 60_000;

interface Note { at: number; pitch: number; length: number; level: number; wave?: OscillatorType; ring?: boolean }
/** One round of each alarm, repeated until it is silenced; `every` is the length of one round in seconds. */
const ROUNDS: Record<AlarmSound, {every: number; notes: Note[]}> = {
  // Two short beeps every second.
  classic: {every: 1, notes: [{at: 0, pitch: 880, length: 0.14, level: 0.5}, {at: 0.2, pitch: 880, length: 0.14, level: 0.5}]},
  // Four quick high beeps, then a rest: a digital watch.
  digital: {every: 1.2, notes: [0, 0.13, 0.26, 0.39].map(at => ({at, pitch: 2093, length: 0.07, level: 0.32, wave: 'square' as const}))},
  // A soft two-tone bell that rings out.
  chime: {every: 2, notes: [{at: 0, pitch: 1319, length: 1.1, level: 0.5, ring: true}, {at: 0.45, pitch: 988, length: 1.3, level: 0.5, ring: true}]},
  // Three notes going up.
  rising: {every: 1.4, notes: [{at: 0, pitch: 659, length: 0.16, level: 0.45}, {at: 0.18, pitch: 831, length: 0.16, level: 0.45}, {at: 0.36, pitch: 988, length: 0.3, level: 0.5}]},
  // Two tones taking turns, like a gentle siren.
  pulse: {every: 1, notes: [{at: 0, pitch: 740, length: 0.24, level: 0.4, wave: 'triangle'}, {at: 0.5, pitch: 988, length: 0.24, level: 0.4, wave: 'triangle'}]},
};

/** One part of a key click: a burst of noise through a band of pitches, dying out at once; `thump` adds the key's low knock. */
interface Click { at: number; band: number; q: number; length: number; level: number; thump?: number }
const CLICKS: Record<ClickSound, Click[]> = {
  // A flat laptop key: a soft tap with a little body.
  macbook: [{at: 0, band: 2400, q: 0.9, length: 0.014, level: 0.5, thump: 230}],
  // A clicky desk keyboard: a sharp snap, then the key landing.
  mechanical: [{at: 0, band: 4200, q: 1.4, length: 0.006, level: 0.55}, {at: 0.005, band: 1900, q: 1, length: 0.02, level: 0.4, thump: 150}],
  // A muffled, rounder click.
  soft: [{at: 0, band: 1300, q: 0.7, length: 0.022, level: 0.45, thump: 180}],
  // The shortest, lightest click.
  short: [{at: 0, band: 3600, q: 1, length: 0.005, level: 0.65}],
};

export interface TimerSounds {
  tick(click?: ClickSound): void;
  start(): void;
  stop(): void;
  /** Plays the alarm until the returned function is called, or for at most a minute. */
  alarm(sound?: AlarmSound): () => void;
}

export function createTimerSounds(): TimerSounds {
  let context: AudioContext | undefined;
  const audio = () => {
    context ??= new AudioContext();
    if (context.state === 'suspended') void context.resume();
    return context;
  };
  const play = (out: AudioNode, at: number, note: Note) => {
    const ctx = out.context, tone = ctx.createOscillator(), level = ctx.createGain(), start = at + note.at;
    tone.type = note.wave ?? 'sine'; tone.frequency.value = note.pitch;
    level.gain.setValueAtTime(0, start);
    level.gain.linearRampToValueAtTime(note.level, start + 0.008);
    if (note.ring) level.gain.exponentialRampToValueAtTime(0.0001, start + note.length);
    else {
      const hold = Math.max(start + 0.009, start + note.length - 0.02);
      level.gain.setValueAtTime(note.level, hold);
      level.gain.linearRampToValueAtTime(0, Math.max(hold + 0.005, start + note.length));
    }
    tone.connect(level).connect(out);
    if (note.ring) {
      // A bell has a quiet higher partial.
      const partial = ctx.createOscillator(), partialLevel = ctx.createGain();
      partial.frequency.value = note.pitch * 2.76;
      partialLevel.gain.setValueAtTime(0, start);
      partialLevel.gain.linearRampToValueAtTime(note.level * 0.25, start + 0.005);
      partialLevel.gain.exponentialRampToValueAtTime(0.0001, start + note.length * 0.5);
      partial.connect(partialLevel).connect(out);
      partial.start(start); partial.stop(start + note.length);
    }
    tone.start(start); tone.stop(start + note.length + 0.02);
  };
  let noise: AudioBuffer | undefined;
  const click = (ctx: AudioContext, at: number, part: Click) => {
    if (!noise || noise.sampleRate !== ctx.sampleRate) {
      noise = ctx.createBuffer(1, Math.round(ctx.sampleRate * 0.05), ctx.sampleRate);
      const data = noise.getChannelData(0);
      for (let index = 0; index < data.length; index++) data[index] = Math.random() * 2 - 1;
    }
    const start = at + part.at, source = ctx.createBufferSource(), band = ctx.createBiquadFilter(), level = ctx.createGain();
    source.buffer = noise;
    band.type = 'bandpass'; band.frequency.value = part.band; band.Q.value = part.q;
    level.gain.setValueAtTime(part.level, start);
    level.gain.exponentialRampToValueAtTime(0.0001, start + part.length);
    source.connect(band).connect(level).connect(ctx.destination);
    source.start(start); source.stop(start + part.length + 0.01);
    if (part.thump) play(ctx.destination, start, {at: 0, pitch: part.thump, length: 0.022, level: 0.12, ring: true});
  };
  return {
    tick(sound = CLICK_SOUND) {
      const ctx = audio();
      for (const part of CLICKS[sound]) click(ctx, ctx.currentTime, part);
    },
    start() {
      const ctx = audio(), now = ctx.currentTime;
      play(ctx.destination, now, {at: 0, pitch: 784, length: 0.09, level: 0.16});
      play(ctx.destination, now, {at: 0.1, pitch: 1175, length: 0.14, level: 0.16});
    },
    stop() {
      // Start's two notes the other way: down.
      const ctx = audio(), now = ctx.currentTime;
      play(ctx.destination, now, {at: 0, pitch: 1175, length: 0.09, level: 0.16});
      play(ctx.destination, now, {at: 0.1, pitch: 784, length: 0.14, level: 0.16});
    },
    alarm(sound = ALARM_SOUND) {
      // A compressor keeps every alarm clear and equally loud at the Mac's volume.
      const ctx = audio(), out = ctx.createDynamicsCompressor(), master = ctx.createGain(), round = ROUNDS[sound];
      out.threshold.value = -18; out.ratio.value = 4; master.gain.value = 1;
      out.connect(master).connect(ctx.destination);
      const first = ctx.currentTime + 0.05, rounds = Math.ceil(ALARM_MAX_MS / 1000 / round.every);
      for (let index = 0; index < rounds; index++) for (const note of round.notes) play(out, first + index * round.every, note);
      let stopped = false;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        master.gain.cancelScheduledValues(ctx.currentTime);
        master.gain.setValueAtTime(0, ctx.currentTime);
        window.setTimeout(() => master.disconnect(), 50);
      };
      window.setTimeout(stop, ALARM_MAX_MS);
      return stop;
    },
  };
}
