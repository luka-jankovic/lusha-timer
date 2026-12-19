/**
 * A countdown in the Mac menu bar, started by one shortcut or a click, shown in hours and minutes; the alarm sounds 10
 * or 5 minutes before the end and at the end. This file is the arithmetic, shared by the countdown, the timer window
 * and the tests.
 */
export const TIMER_MAX_MS = 24 * 60 * 60_000 - 60_000;
export const TIMER_MIN_MS = 60_000;
/** The alarm sounds for at most a minute, unless it is silenced sooner. */
export const TIMER_BEEP_MS = 60_000;
/** An alarm blinks for 5 minutes, then stays red without blinking. */
export const TIMER_BLINK_MS = 5 * 60_000;
export const TIMER_DEFAULT_MS = 60 * 60_000;

export type TimerBeep = 'warn' | 'end';
/**
 * What the small window is told: the end (null when no timer runs), the time left of a paused timer, the countdown's
 * clock, whether it beeps, and which alarm is showing (until OK, a longer time or Stop).
 */
export interface TimerView {
  endsAt: number | null; pausedLeft: number | null; now: number; ended: boolean; beeping: boolean; lastMs: number; alert: TimerBeep | null;
  /** False once an alarm has blinked for 5 minutes: it stays on screen, red, without blinking. */
  blinking?: boolean;
  /**
   * The end came while the Mac was closed, asleep or off. It shows "Time's up · 25 min ago" with the same choices,
   * blinks, and makes no sound.
   */
  late?: boolean;
}
export type TimerAction = 'state' | 'start' | 'start-at' | 'stop' | 'hush' | 'hide' | 'pause' | 'resume' | 'extend' | 'dismiss';
export interface TimerBridge {
  call(action: TimerAction, value?: number): Promise<TimerView>;
  onState(listener: (view: TimerView) => void): void;
  onOpened(listener: (view: TimerView) => void): void;
  onBeep(listener: (kind: TimerBeep) => void): void;
  onHush(listener: () => void): void;
}

/**
 * How long before the end the alarm first sounds, from the timer's length in whole minutes. Under 10 minutes: never
 * before the end. From 10 to 19: five minutes before. From 20 on: ten minutes before.
 */
export function warnBefore(minutes: number): number {
  return minutes >= 20 ? 10 * 60_000 : minutes >= 10 ? 5 * 60_000 : 0;
}
/** Whole minutes still to go, rounded up, so it never shows 0 before the end. */
export function minutesLeft(endsAt: number, now: number): number {
  return Math.max(0, Math.ceil((endsAt - now) / 60_000));
}
/** The menu bar text: "2h 59m", "59m", "0m". */
export function menuTitle(minutes: number): string {
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return hours ? `${hours}h ${String(rest).padStart(2, '0')}m` : `${rest}m`;
}
/** A local clock time as "08:10". */
export function clockText(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}
