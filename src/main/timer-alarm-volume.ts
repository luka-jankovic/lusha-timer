/** Where the Mac's sound goes now, how loud, and whether a microphone is in use (a call, or dictation). */
export interface AudioRoute { device: number; transport: 'speakers' | 'headphones' | 'bluetooth' | 'other'; volume: number; muted: boolean; micInUse: boolean }
export interface AudioControl {
  route(): Promise<AudioRoute | null>;
  /** Sets the volume and mute of `device` only if it is still the output. */
  set(device: number, volume: number, muted: boolean): Promise<AudioRoute | null>;
}
/** Bluetooth headphones or speakers, and wired headphones, are never set quieter than this for the alarm. */
export const EARS_VOLUME = 0.25;
/** The MacBook's own speakers go up to 75% for the alarm, not full. */
export const PUBLIC_SPEAKER_VOLUME = 0.75;

/**
 * How loud the Mac plays while the alarm sounds. The MacBook's own speakers: up to `speakers`. Bluetooth headphones or
 * speakers (and wired headphones): at least 25%, never lowered. During a call (a microphone in use): untouched. Any
 * other output (a screen, AirPlay, a USB device): untouched. Null means leave the volume as it is. `speakers` is how
 * loud the own speakers go (full by default; the app uses PUBLIC_SPEAKER_VOLUME); louder than that is never lowered.
 */
export function alarmVolume(route: AudioRoute, speakers = 1): {volume: number; muted: false} | null {
  if (route.micInUse || route.volume < 0) return null;
  if (route.transport === 'speakers') return route.volume >= speakers - 0.005 && !route.muted ? null : {volume: Math.max(route.volume, speakers), muted: false};
  if (route.transport === 'bluetooth' || route.transport === 'headphones') {
    return route.volume < EARS_VOLUME || route.muted ? {volume: Math.max(route.volume, EARS_VOLUME), muted: false} : null;
  }
  return null;
}

/**
 * What the alarm changed, kept on disk for as long as the volume is raised, so a crash in that minute cannot leave the
 * Mac loud.
 */
export interface RaisedVolume { device: number; transport: AudioRoute['transport']; volume: number; muted: boolean; raisedVolume: number; raisedMuted: boolean }
export interface VolumeNote { load(): unknown; save(note: RaisedVolume | null): void }
const keep = (note: VolumeNote | undefined, value: RaisedVolume | null) => { try { note?.save(value); } catch { /* The alarm is louder than the note is important. */ } };

/**
 * Raises the volume for the alarm and returns what puts it back exactly as it was. If the user changed the volume or
 * the output meanwhile, their choice stays.
 */
export async function raiseForAlarm(control: AudioControl, note?: VolumeNote, speakers = 1): Promise<() => Promise<void>> {
  const before = await control.route();
  const target = before && alarmVolume(before, speakers);
  if (!before || !target) return async () => {};
  keep(note, {device: before.device, transport: before.transport, volume: before.volume, muted: before.muted, raisedVolume: target.volume, raisedMuted: false});
  const raised = await control.set(before.device, target.volume, false);
  if (!raised) { keep(note, null); return async () => {}; }
  return async () => {
    try {
      const now = await control.route();
      if (!now || now.device !== before.device || Math.abs(now.volume - raised.volume) > 0.02 || now.muted !== raised.muted) return;
      await control.set(before.device, before.volume, before.muted);
    } finally { keep(note, null); }
  };
}

function parseNote(value: unknown): RaisedVolume | null {
  const note = value as Partial<RaisedVolume> | null;
  return note !== null && typeof note === 'object' && Number.isSafeInteger(note.device) && TRANSPORTS.has(note.transport as string)
    && typeof note.volume === 'number' && note.volume >= 0 && note.volume <= 1 && typeof note.muted === 'boolean'
    && typeof note.raisedVolume === 'number' && typeof note.raisedMuted === 'boolean' ? note as RaisedVolume : null;
}

/**
 * At the helper's start: if it stopped while the alarm had the volume raised (a crash, the battery ran out), the old
 * volume comes back, but only if the sound still goes to the same output and still stands where the alarm left it. The
 * MacBook's own speakers count as the same output after a restart of the Mac, when their number can change.
 */
export async function restoreAfterCrash(control: AudioControl, note: VolumeNote): Promise<boolean> {
  let left: RaisedVolume | null = null;
  try { left = parseNote(note.load()); } catch { left = null; }
  if (!left) return false;
  try {
    const now = await control.route();
    const same = now !== null && (now.device === left.device || (left.transport === 'speakers' && now.transport === 'speakers'));
    if (!now || !same || Math.abs(now.volume - left.raisedVolume) > 0.02 || now.muted !== left.raisedMuted) return false;
    return (await control.set(now.device, left.volume, left.muted)) !== null;
  } finally { keep(note, null); }
}

/** One alarm at a time: raise when it starts to sound, put back when it is silenced or stops by itself. */
export class AlarmVolume {
  #queue: Promise<unknown> = Promise.resolve();
  #restore: (() => Promise<void>) | undefined;
  #raised = false;
  constructor(readonly control: AudioControl, readonly note?: VolumeNote, readonly speakers = 1) {}
  /** Once, at the start, before any alarm. */
  recover(): void {
    const note = this.note;
    if (note) this.#enqueue(async () => { await restoreAfterCrash(this.control, note); });
  }
  raise(): void {
    if (this.#raised) return;
    this.#raised = true;
    this.#enqueue(async () => { this.#restore = await raiseForAlarm(this.control, this.note, this.speakers); });
  }
  restore(): void {
    if (!this.#raised) return;
    this.#raised = false;
    this.#enqueue(async () => { const restore = this.#restore; this.#restore = undefined; await restore?.(); });
  }
  /** On quit: the volume goes back first. */
  async close(): Promise<void> { this.restore(); await this.#queue; }
  #enqueue(job: () => Promise<void>): void { this.#queue = this.#queue.then(job).catch(() => {}); }
}

const TRANSPORTS = new Set(['speakers', 'headphones', 'bluetooth', 'other']);
/** Reads what the timer helper's sound part reports (native/timer-audio.c); anything else is no answer. */
export function parseRoute(text: string): AudioRoute | null {
  try {
    const value = JSON.parse(text) as Partial<AudioRoute>;
    return Number.isSafeInteger(value.device) && TRANSPORTS.has(value.transport as string) && typeof value.volume === 'number'
      && value.volume <= 1 && typeof value.muted === 'boolean' && typeof value.micInUse === 'boolean' ? value as AudioRoute : null;
  } catch { return null; }
}
