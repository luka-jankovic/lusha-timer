import {TIMER_BEEP_MS, TIMER_DEFAULT_MS, TIMER_MAX_MS, TIMER_MIN_MS, menuTitle, minutesLeft, warnBefore, type TimerBeep, type TimerView} from '../shared/timer.js';

/**
 * What survives a restart of the app: the end or the time left of a paused timer, whether
 * the first alarm has sounded, how long before the end it sounds, and the last length used.
 */
export interface SavedTimer { endsAt: number | null; pausedLeft: number | null; warned: boolean; warnMs: number; ended: boolean; lastMs: number }
export interface TimerClockDeps {
  now(): number;
  load(): unknown;
  save(state: SavedTimer): void;
  /** The menu bar text, or null when there is no timer. */
  show(title: string | null): void;
  /** `late`: the end came while the Mac was closed, asleep or off; it is shown without a sound. */
  beep(kind: TimerBeep, late?: boolean): void;
}
/** A timer that ended longer ago than this while the timer was not running is forgotten instead of shown as over. */
const FORGET_MS = 7 * 24 * 60 * 60_000;
/** An end noticed later than this (the Mac was closed, asleep or off) is late: shown, blinking, without a sound. */
const LATE_BEEP_MS = 60_000;
const IDLE: Omit<SavedTimer, 'lastMs'> = {endsAt: null, pausedLeft: null, warned: false, warnMs: 0, ended: false};
const validWarn = (value: unknown): value is number => value === 0 || value === 5 * 60_000 || value === 10 * 60_000;

/**
 * The countdown behind the menu bar timer. It keeps no time of its own: every tick reads the clock, so sleep, a busy
 * Mac or a restart never make it drift. The first alarm sounds 10 or 5 minutes before the end (by the timer's length,
 * `warnBefore`), the second at the end; a timer can be paused and resumed.
 */
export class TimerClock {
  #deps: TimerClockDeps;
  #state: SavedTimer = {...IDLE, lastMs: TIMER_DEFAULT_MS};
  #beepUntil = 0;
  #shown: string | null | undefined;
  /** An end that already sounded before a restart, still unanswered: shown again without a sound. */
  #quietEnd = false;

  constructor(deps: TimerClockDeps) {
    this.#deps = deps;
    const saved = deps.load() as Partial<SavedTimer> | undefined, now = deps.now();
    if (saved && typeof saved === 'object') {
      if (typeof saved.lastMs === 'number' && saved.lastMs >= TIMER_MIN_MS && saved.lastMs <= TIMER_MAX_MS) this.#state.lastMs = Math.round(saved.lastMs);
      const warnMs = validWarn(saved.warnMs) ? saved.warnMs : warnBefore(Math.ceil(this.#state.lastMs / 60_000));
      const {endsAt, pausedLeft} = saved;
      if (typeof pausedLeft === 'number' && Number.isFinite(pausedLeft) && pausedLeft > 0 && pausedLeft <= TIMER_MAX_MS) {
        this.#state = {...this.#state, ...IDLE, pausedLeft: Math.round(pausedLeft), warnMs, warned: saved.warned === true || warnMs === 0};
      } else if (typeof endsAt === 'number' && Number.isFinite(endsAt) && endsAt - now <= TIMER_MAX_MS && now - endsAt <= FORGET_MS) {
        // An end that came while the timer was not running (Mac off, a restart) is shown when it is back, "Time's up ·
        // 25 min ago", with the same choices; a late or already sounded end makes no sound.
        const over = endsAt <= now;
        this.#state = {...this.#state, ...IDLE, endsAt, warnMs, warned: saved.warned === true || warnMs === 0 || over};
        this.#quietEnd = over && saved.ended === true;
      }
    }
    this.tick();
  }
  /** Starts (or restarts) a timer that ends `ms` from now. */
  start(ms: number): void {
    if (!Number.isFinite(ms) || ms < TIMER_MIN_MS || ms > TIMER_MAX_MS) return;
    this.startAt(this.#deps.now() + Math.round(ms));
  }
  /** Starts (or restarts) a timer that ends at a clock time. */
  startAt(endsAt: number): void {
    const now = this.#deps.now(), ms = endsAt - now;
    if (!Number.isFinite(endsAt) || ms <= 0 || ms > TIMER_MAX_MS) return;
    this.#hush();
    // The length as the user saw it (whole minutes, rounded up) decides when the first alarm sounds.
    const minutes = Math.ceil(ms / 60_000), warnMs = warnBefore(minutes);
    this.#state = {...IDLE, endsAt: Math.round(endsAt), warnMs, warned: warnMs === 0, lastMs: Math.min(TIMER_MAX_MS, Math.max(TIMER_MIN_MS, minutes * 60_000))};
    this.#save();
    this.tick();
  }
  /** Freezes a running timer with its time left. */
  pause(): void {
    const {endsAt, ended} = this.#state, now = this.#deps.now();
    if (endsAt === null || ended || endsAt <= now) return;
    this.#state = {...this.#state, endsAt: null, pausedLeft: endsAt - now};
    this.#save();
    this.tick();
  }
  resume(): void {
    const {pausedLeft} = this.#state;
    if (pausedLeft === null) return;
    this.#state = {...this.#state, endsAt: this.#deps.now() + pausedLeft, pausedLeft: null};
    this.#save();
    this.tick();
  }
  stop(): void {
    this.#hush();
    this.#state = {...IDLE, lastMs: this.#state.lastMs};
    this.#save();
    this.tick();
  }
  /** Stops an alarm that is still sounding. */
  hush(): boolean { const was = this.beeping; this.#hush(); return was; }
  #hush(): void { this.#beepUntil = 0; }
  #save(): void { this.#deps.save({...this.#state}); }
  get beeping(): boolean { return this.#deps.now() < this.#beepUntil; }
  /** Called about once a second: sounds the first alarm and the end alarm once each, and keeps the menu bar text right. */
  tick(): void {
    const now = this.#deps.now(), {endsAt, pausedLeft} = this.#state;
    let title: string | null = null;
    if (pausedLeft !== null) title = menuTitle(Math.ceil(pausedLeft / 60_000));
    else if (endsAt !== null) {
      const left = endsAt - now;
      if (!this.#state.ended && left <= 0) {
        this.#state = {...this.#state, ended: true, warned: true};
        this.#save();
        // Noticed more than a minute late (the Mac was closed, asleep or off): no sound.
        if (this.#quietEnd || -left > LATE_BEEP_MS) this.#deps.beep('end', true);
        else this.#beep('end');
        this.#quietEnd = false;
      } else if (!this.#state.warned && left <= this.#state.warnMs) {
        this.#state = {...this.#state, warned: true};
        this.#save();
        this.#beep('warn');
      }
      title = menuTitle(minutesLeft(endsAt, now));
    }
    if (title !== this.#shown) { this.#shown = title; this.#deps.show(title); }
  }
  #beep(kind: TimerBeep): void { this.#beepUntil = this.#deps.now() + TIMER_BEEP_MS; this.#deps.beep(kind); }
  view(): TimerView {
    const {endsAt, pausedLeft, ended, lastMs} = this.#state;
    return {endsAt, pausedLeft, now: this.#deps.now(), ended, beeping: this.beeping, lastMs, alert: null};
  }
}
