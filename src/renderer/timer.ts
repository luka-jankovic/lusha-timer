import {clockText, menuTitle, minutesLeft, TIMER_DEFAULT_MS, TIMER_MAX_MS, type TimerBeep, type TimerBridge, type TimerView} from '../shared/timer.js';
import {CLICK_SOUND, CLICK_SOUNDS, createTimerSounds, type ClickSound} from './timer-sounds.js';

/**
 * The menu bar timer's small window. It opens at the current time and the user moves it to the end of work: two fingers
 * over the hour or minute frame, the arrows, a quick length bottom left (10 to 90 minutes; the chosen one gets a blue
 * frame). No typing a time: a double or two-finger click on the clock does nothing more than a click. Under the clock
 * the length as the menu bar will show it ("2h 20m"). Start or Enter starts; while a timer runs the clock shows its end
 * and the time left, with Pause and Stop. The alarm (10 or 5 minutes before the end, and at the end) turns the window
 * into a red, blinking alarm: OK before the end; +5 to +30 or Stop at the end. The first click or key only silences an
 * alarm that sounds. Everything shows and hides at once (no fading).
 */
const bridge = (window as unknown as {lushaTimer: TimerBridge}).lushaTimer;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const card = $('card'), setter = $('setter'), alarm = $('alarm'), digits = $('digits'), hours = $('hours'), minutes = $('minutes');
const line = $('line'), quick = $('quick'), side = $('side'), action = $('action');
const resetButton = $<HTMLButtonElement>('reset');
const alarmTitle = $('alarm-title'), alarmSub = $('alarm-sub'), extend = $('extend'), alarmStop = $('alarm-stop'), alarmOk = $('alarm-ok');
const chips = [...quick.querySelectorAll<HTMLButtonElement>('.quick')];
const MINUTE = 60_000, WHEEL_STEP = 22, BLINK_MS = 500;
const sounds = createTimerSounds();

let view: TimerView = {endsAt: null, pausedLeft: null, now: Date.now(), ended: false, beeping: false, lastMs: TIMER_DEFAULT_MS, alert: null};
let offset = 0, endAt = Date.now(), field: 'h' | 'm' | null = null, scrolled = 0, swallowClick = false;
let blink: number | undefined;
const now = () => Date.now() + offset;
const running = () => view.endsAt !== null && !view.ended;
const paused = () => view.pausedLeft !== null;
const floorMinute = (at: number) => Math.floor(at / MINUTE) * MINUTE;
/** Whole minutes to the chosen end, rounded up as the menu bar shows them. */
const ahead = () => Math.ceil((endAt - now()) / MINUTE);
/** A running timer whose end the user has not moved. */
const untouched = () => running() && endAt === view.endsAt;
const two = (value: number) => String(value).padStart(2, '0');
/** The click for moving the time: the chosen one, or one picked on the try-out page. */
const clickSound = (): ClickSound => {
  const picked = document.documentElement.dataset.clickSound as ClickSound | undefined;
  return picked && CLICK_SOUNDS.includes(picked) ? picked : CLICK_SOUND;
};

function apply(next: TimerView): void { view = next; offset = next.now - Date.now(); }
/** Back to the start: a running timer's end, a paused timer's end if resumed now, otherwise the current minute. */
function reset(): void {
  endAt = running() ? view.endsAt! : paused() ? now() + view.pausedLeft! : floorMinute(now());
  field = null; scrolled = 0;
}
function setEnd(at: number): void {
  endAt = Math.min(now() + TIMER_MAX_MS, Math.max(floorMinute(now()), at));
  render();
}
/** Hours move by an hour; minutes by one, or by five landing on whole fives (from 00:13, five up is 00:15). */
function move(which: 'h' | 'm', direction: 1 | -1, five = false): void {
  if (paused()) return;
  const before = endAt;
  if (which === 'h') setEnd(endAt + direction * 60 * MINUTE);
  else {
    const base = floorMinute(endAt);
    if (!five) setEnd(base + direction * MINUTE);
    else {
      const minute = new Date(base).getMinutes();
      const target = direction > 0 ? (Math.floor(minute / 5) + 1) * 5 : (Math.ceil(minute / 5) - 1) * 5;
      setEnd(base + (target - minute) * MINUTE);
    }
  }
  if (endAt !== before) sounds.tick(clickSound());
}
function render(): void {
  const alerting = view.alert !== null;
  setter.hidden = alerting; alarm.hidden = !alerting;
  if (alerting) { renderAlarm(); return; }
  if (paused()) endAt = now() + view.pausedLeft!;
  else if (!untouched() && endAt < floorMinute(now())) endAt = floorMinute(now());
  const left = ahead(), at = new Date(endAt);
  hours.textContent = two(at.getHours());
  minutes.textContent = two(at.getMinutes());
  hours.classList.toggle('selected', field === 'h');
  minutes.classList.toggle('selected', field === 'm');
  line.classList.remove('alert');
  line.textContent = paused() ? `Paused · ${menuTitle(Math.ceil(view.pausedLeft! / MINUTE))}`
    : left > 0 ? menuTitle(left)
    : view.ended ? "Time's up" : '';
  quick.hidden = running() || paused();
  // Reset: back to the current time; only while choosing a time, dimmed when nothing has changed, gone once a timer
  // runs.
  resetButton.hidden = running() || paused();
  resetButton.disabled = field === null && endAt === floorMinute(now());
  for (const chip of chips) chip.classList.toggle('selected', left === Number(chip.dataset.minutes));
  // Left: Pause while it runs, Stop while paused. Right: Start for a new or moved end, Resume, or Stop.
  side.hidden = !(running() || paused());
  side.textContent = paused() ? 'Stop' : 'Pause';
  const start = view.endsAt === null && !paused() || (left > 0 && running() && !untouched()) || (view.ended && left > 0);
  action.textContent = start ? 'Start' : paused() ? 'Resume' : 'Stop';
  action.classList.toggle('primary', start || paused());
  action.classList.toggle('plain', !(start || paused()));
}
/** "25 min ago", "3h 10m ago", "2 days ago". */
function agoText(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / MINUTE));
  if (minutes >= 48 * 60) return `${Math.floor(minutes / (24 * 60))} days ago`;
  return minutes >= 60 ? `${menuTitle(minutes)} ago` : `${minutes} min ago`;
}
function renderAlarm(): void {
  const end = view.alert === 'end';
  // An end that came while the Mac was closed, asleep or off says how long ago it was.
  alarmTitle.textContent = end ? (view.late && view.endsAt !== null ? `Time's up · ${agoText(now() - view.endsAt)}` : "Time's up") : `${view.endsAt === null ? 0 : minutesLeft(view.endsAt, now())} min left`;
  alarmSub.textContent = view.endsAt === null ? '' : `${end ? 'Ended' : 'Ends'} at ${clockText(view.endsAt)}`;
  extend.hidden = !end; alarmStop.hidden = !end; alarmOk.hidden = end;
}
/** The red frame blinks on and off while an alarm shows (no fading); after 5 minutes it stays red without blinking. */
function flashing(next: TimerView): void {
  const on = next.alert !== null, blinks = on && next.blinking !== false;
  if (blinks && blink === undefined) { card.classList.add('flash'); blink = window.setInterval(() => card.classList.toggle('flash'), BLINK_MS); }
  if (!blinks) { if (blink !== undefined) { window.clearInterval(blink); blink = undefined; } card.classList.toggle('flash', on); }
}
/** After an answer from the countdown: the window shows its state again from the start. */
function settled(next: TimerView): void { apply(next); flashing(next); reset(); render(); }
function started(next: TimerView): void { settled(next); if (next.endsAt !== null && !next.ended) sounds.start(); }
function submit(): void {
  if (paused()) {
    void bridge.call('resume').then(started);
  } else if (ahead() > 0 && !untouched()) {
    void bridge.call('start-at', endAt).then(started);
  }
}
function stop(): void { void bridge.call('stop').then(next => { quiet(); settled(next); sounds.stop(); }); }
/** The alarm sound itself plays in the helper; here the window only stops showing it as sounding. */
function quiet(): void { view = {...view, beeping: false}; }
function showAlert(next: TimerView): void {
  view = next; flashing(next); render();
}
/** Any key or click while the alarm sounds only silences it; the alarm stays for OK, a longer time or Stop. */
function hush(event: Event, swallow: boolean): boolean {
  if (!view.beeping) return false;
  quiet(); void bridge.call('hush');
  if (swallow) { event.preventDefault(); event.stopPropagation(); }
  return true;
}

bridge.onOpened(next => { apply(next); reset(); flashing(next); render(); card.focus(); });
bridge.onState(next => {
  const followed = untouched(); apply(next);
  if (followed && running()) endAt = view.endsAt!;
  flashing(next);
  render();
});
bridge.onBeep((kind: TimerBeep) => {
  // The helper plays the alarm through the Mac's own sound system; the window shows it (a late end: no sound).
  showAlert({...view, alert: kind});
});
bridge.onHush(() => { quiet(); render(); });

document.addEventListener('keydown', event => {
  if (hush(event, true)) return;
  const key = event.key;
  if (view.alert !== null) {
    // Before the end Enter or Esc is OK; at the end the user chooses with the buttons.
    if (view.alert === 'warn' && (key === 'Enter' || key === 'Escape')) { event.preventDefault(); quiet(); void bridge.call('dismiss').then(settled); }
    return;
  }
  if (key === 'Escape') {
    // A moved end of a running timer goes back first; otherwise the window closes.
    if (running() && !untouched()) { reset(); render(); } else void bridge.call('hide');
  } else if (key === 'Enter') submit();
  else if (key === 'ArrowLeft' || key === 'ArrowRight') { field = key === 'ArrowLeft' ? 'h' : 'm'; render(); }
  else if (key === 'ArrowUp' || key === 'ArrowDown') { field ??= 'm'; move(field, key === 'ArrowUp' ? 1 : -1, event.shiftKey); }
  else return;
  event.preventDefault();
}, {capture: true});
// The click that silences an alarm does nothing else, except OK before the end (OK silences and closes at once).
document.addEventListener('pointerdown', event => {
  if (!card.contains(event.target as Node)) return;
  const ok = (event.target as HTMLElement).closest('#alarm-ok');
  if (hush(event, !ok)) swallowClick = !ok;
}, {capture: true});
document.addEventListener('click', event => { if (swallowClick) { swallowClick = false; event.preventDefault(); event.stopPropagation(); } }, {capture: true});
for (const [element, which] of [[hours, 'h'], [minutes, 'm']] as const) {
  element.addEventListener('click', () => { if (!paused()) { field = which; render(); } card.focus(); });
}
resetButton.addEventListener('click', () => { reset(); render(); card.focus(); });
// A two-finger click on the clock opens no menu.
digits.addEventListener('contextmenu', event => event.preventDefault());
// Two fingers up or down: over the hour frame by an hour, anywhere else on the clock by five minutes.
$('clock').addEventListener('wheel', event => {
  event.preventDefault();
  if (paused()) return;
  scrolled += event.deltaY;
  const which = (event.target as HTMLElement).closest('#hours') ? 'h' : 'm';
  while (Math.abs(scrolled) >= WHEEL_STEP) { const direction = scrolled < 0 ? 1 : -1; scrolled += direction * WHEEL_STEP; move(which, direction, true); }
}, {passive: false});
for (const chip of chips) chip.addEventListener('click', () => { setEnd(now() + Number(chip.dataset.minutes) * MINUTE); sounds.tick(clickSound()); card.focus(); });
side.addEventListener('click', () => {
  if (paused()) stop();
  else void bridge.call('pause').then(settled);
  card.focus();
});
action.addEventListener('click', () => { if (action.textContent === 'Stop') stop(); else submit(); card.focus(); });
for (const button of extend.querySelectorAll<HTMLButtonElement>('.quick')) {
  button.addEventListener('click', () => { quiet(); void bridge.call('extend', Number(button.dataset.minutes)).then(started); });
}
alarmStop.addEventListener('click', () => { quiet(); stop(); });
alarmOk.addEventListener('click', () => { quiet(); void bridge.call('dismiss').then(settled); });
void bridge.call('state').then(next => { apply(next); reset(); flashing(next); render(); });
