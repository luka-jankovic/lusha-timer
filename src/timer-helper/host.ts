import {TimerClock} from '../main/timer-clock.js';
import {countdownPixels, countdownStep, ICON_PIXELS, ICON_STEPS, pausePixels, stopwatchPixels} from '../main/timer-icon.js';
import {AlarmVolume, PUBLIC_SPEAKER_VOLUME, parseRoute} from '../main/timer-alarm-volume.js';
import {TIMER_BLINK_MS, type TimerAction, type TimerBeep, type TimerView} from '../shared/timer.js';

/** What the timer helper's native part offers the countdown (native/timer-helper.m). */
export interface TimerNative {
  load(): string;
  save(json: string): void;
  title(text: string): void;
  /** The menu bar icon: its alpha pixels the first time a key is shown, later only the key. */
  icon(key: string, alpha: number[] | null, red: boolean): void;
  show(width: number, height: number, focus: boolean): void;
  hide(): void;
  visible(): boolean;
  panel(channel: 'state' | 'opened' | 'beep' | 'hush', json: string): void;
  audioRoute(): string;
  audioSet(device: number, volume: number, muted: boolean): string;
  /** What the alarm changed in the volume, kept on disk while it is raised; an empty text removes it. */
  loadRaised(): string;
  saveRaised(json: string): void;
  /** While true the Mac does not fall asleep by itself (the screen may still turn off). */
  awake(on: boolean): void;
  /**
   * The alarm plays through the Mac's own sound system, not the hidden web page, so it sounds after sleep or an output
   * change too. True when the sound started.
   */
  alarm(on: boolean): boolean;
  /** One line in the timer's diary (written only when the app runs with --diary). */
  log(json: string): void;
}
export interface TimerHost {
  toggle(fromMenuBar: boolean): void;
  call(action: string, value: unknown): string;
  blurred(): void;
  /** Every half second. */
  tick(): void;
  close(): void;
}

const SIZE = {width: 340, height: 206};
/** The alarm needs more room: the big text and the choices. */
const ALARM_SIZE = {width: 380, height: 226};
const RED = 'red';

function alphaOf(step: number): number[] {
  const pixels = step === -2 ? pausePixels() : step < 0 ? stopwatchPixels() : countdownPixels(step / ICON_STEPS);
  const alpha = new Array<number>(ICON_PIXELS * ICON_PIXELS);
  for (let index = 0; index < alpha.length; index++) alpha[index] = pixels[index * 4 + 3]!;
  return alpha;
}

/**
 * The menu bar timer, as its own small app. The timer icon always stands in the menu bar (a stopwatch without a timer,
 * a pause sign while paused, the ring that empties while it runs), with the hours and minutes left beside it; a click
 * or Control+Option+T opens the window right under it. The alarm (10 or 5 minutes before the end, and at the end) opens
 * the window by itself without taking the keyboard; the volume rises while it sounds, for at most a minute; the window
 * stays until OK (before the end) or a longer time or Stop (at the end), and at the end the menu bar icon blinks red.
 * The blinking stops by itself after 5 minutes; the window and the icon then stay red, without blinking, until
 * answered.
 *
 * While a timer counts down or the alarm sounds, the Mac is kept from falling asleep by itself, so the alarm comes on
 * time on battery too (a closed lid still sleeps); a volume left raised by a crash is put back at the next start; and
 * nothing that fails around the alarm (the volume, the disk) may keep it from sounding.
 */
export function createTimerHost(native: TimerNative, now: () => number = () => Date.now()): TimerHost {
  let alert: TimerBeep | null = null, sounding = false, blinking = false, red = false, half = false, hiddenAt = 0;
  let shownIcon: string | undefined, awake = false, alertAt = 0, blinkOver = false, late = false;
  // An end found while starting up waits until everything below is ready.
  let ready = false, early: [TimerBeep, boolean] | null = null;
  const sent = new Set<string>();
  /** The alarm must sound whatever else fails. */
  const attempt = (work: () => void) => { try { work(); } catch { /* Volume or disk failed: the alarm goes on. */ } };
  /** The timer's diary: what happened and when, so a missed alarm can be explained. No text, no network. */
  const note = (event: string, extra: Record<string, unknown> = {}) => attempt(() => native.log(JSON.stringify({at: new Date(now()).toISOString(), kind: 'timer', event, ...extra})));
  const route = (): Record<string, unknown> => { try { return parseRoute(native.audioRoute()) as unknown as Record<string, unknown> ?? {route: 'unknown'}; } catch { return {route: 'unknown'}; } };
  const volume = new AlarmVolume({
    route: async () => parseRoute(native.audioRoute()),
    set: async (device, level, muted) => parseRoute(native.audioSet(device, level, muted)),
  }, {
    load: () => { const text = native.loadRaised(); return text ? JSON.parse(text) : null; },
    save: note => native.saveRaised(note ? JSON.stringify(note) : ''),
  }, PUBLIC_SPEAKER_VOLUME);
  // A volume left raised by a crash goes back before any new alarm.
  volume.recover();
  const clock = new TimerClock({
    now,
    load: () => { const text = native.load(); try { return text ? JSON.parse(text) : undefined; } catch { return undefined; } },
    save: state => native.save(JSON.stringify(state)),
    show: title => native.title(title ?? ''),
    beep: (kind, isLate) => { if (ready) sound(kind, isLate === true); else early = [kind, isLate === true]; },
  });
  const flashes = () => alert !== null && now() - alertAt < TIMER_BLINK_MS;
  const view = (): TimerView => ({...clock.view(), alert, blinking: flashes(), late: alert !== null && late});
  const send = (channel: 'state' | 'opened' | 'beep' | 'hush', value: unknown) => native.panel(channel, JSON.stringify(value ?? null));
  /** The filled slice follows the share of time left, in 48 steps around the circle; red while the end alarm blinks. */
  function refreshIcon(): void {
    const step = countdownStep(view()), key = red ? RED : String(step);
    if (key === shownIcon) return;
    shownIcon = key;
    native.icon(key, sent.has(key) ? null : alphaOf(red ? ICON_STEPS : step), red);
    sent.add(key);
  }
  /** Awake while it counts down (not while paused) and while the alarm sounds. */
  function refreshAwake(): void {
    const state = clock.view(), wanted = (state.endsAt !== null && !state.ended) || sounding;
    if (wanted === awake) return;
    awake = wanted;
    note(wanted ? 'awake-on' : 'awake-off');
    attempt(() => native.awake(wanted));
  }
  /** The alarm's sound ended (silenced, or after a minute): music and volume go back as they were. */
  function quiet(reason = 'silenced'): void {
    if (!sounding) return;
    sounding = false;
    attempt(() => { native.alarm(false); });
    volume.restore();
    note('sound-off', {reason});
  }
  /** The alarm is answered: OK, a longer time, Stop or a new start. */
  function answered(): void { alert = null; late = false; clock.hush(); quiet('answered'); blinking = false; red = false; refreshIcon(); }
  function sound(kind: TimerBeep, isLate = false): void {
    alert = kind; alertAt = now(); blinkOver = false; late = isLate;
    const ends = clock.view().endsAt;
    note(kind, {late: isLate, endsAt: ends === null ? null : new Date(ends).toISOString()});
    // A late end (the Mac was closed, asleep or off) only shows and blinks; no sound, no volume.
    if (!isLate && !sounding) {
      sounding = true;
      const before = route();
      volume.raise();
      let started = false;
      attempt(() => { started = native.alarm(true); });
      note('sound-on', {started, ...before});
    }
    if (kind === 'end') { blinking = true; red = true; refreshIcon(); }
    send('state', view());
    send('beep', kind);
    native.show(ALARM_SIZE.width, ALARM_SIZE.height, false);
  }
  refreshIcon();
  refreshAwake();
  note('helper-start', {state: clock.view().pausedLeft !== null ? 'paused' : clock.view().endsAt !== null ? 'running' : 'idle'});
  ready = true;
  const waiting = early as [TimerBeep, boolean] | null;
  early = null;
  if (waiting) sound(waiting[0], waiting[1]);
  return {
    toggle(fromMenuBar) {
      if (fromMenuBar && now() - hiddenAt < 400) return;
      // A click or the shortcut while it sounds only silences it.
      if (clock.hush()) { quiet('silenced'); send('hush', null); if (native.visible()) return; }
      // An alarm waiting for an answer stays open.
      if (alert !== null) { if (!native.visible()) native.show(ALARM_SIZE.width, ALARM_SIZE.height, false); return; }
      if (native.visible()) { native.hide(); return; }
      send('opened', view());
      native.show(SIZE.width, SIZE.height, true);
    },
    call(action, value) {
      const number = typeof value === 'number' && Number.isFinite(value) ? value : undefined;
      if (action !== 'state' && action !== 'hide') note(`user-${action}`, number === undefined ? {} : action === 'start-at' ? {endsAt: new Date(number).toISOString()} : {value: number});
      switch (action as TimerAction) {
        case 'state': break;
        case 'start': if (number !== undefined) { answered(); clock.start(number); } native.hide(); break;
        case 'start-at': if (number !== undefined) { answered(); clock.startAt(number); } native.hide(); break;
        case 'stop': answered(); clock.stop(); native.hide(); break;
        case 'pause': clock.pause(); native.hide(); break;
        case 'resume': clock.resume(); native.hide(); break;
        // At the end: the same alarm again in 5, 10, 15 or 30 minutes.
        case 'extend': if (number !== undefined && Number.isInteger(number) && number >= 1 && number <= 60) { answered(); clock.start(number * 60_000); native.hide(); } break;
        // Before the end: OK.
        case 'dismiss': answered(); native.hide(); break;
        case 'hush': clock.hush(); quiet('silenced'); break;
        case 'hide': if (alert === null) native.hide(); break;
        default: throw new Error('TIMER_FORBIDDEN');
      }
      refreshIcon();
      refreshAwake();
      return JSON.stringify(view());
    },
    blurred() {
      // Like a menu: a click anywhere else closes it. An alarm stays until it is answered.
      if (alert === null && native.visible()) { hiddenAt = now(); native.hide(); }
    },
    tick() {
      half = !half;
      if (blinking) red = !red;
      // After 5 minutes the alarm stops blinking: steady red until OK, a longer time or Stop.
      if (alert !== null && !blinkOver && !flashes()) { blinkOver = true; if (blinking) { blinking = false; red = true; } send('state', view()); }
      clock.tick();
      // After a minute the alarm stops sounding by itself; it stays on screen.
      if (sounding && !clock.beeping) { quiet('one-minute'); send('hush', null); }
      refreshIcon();
      refreshAwake();
      if (half && native.visible()) send('state', view());
    },
    close() { quiet('closed'); note('helper-close'); void volume.close(); if (awake) { awake = false; attempt(() => native.awake(false)); } },
  };
}
