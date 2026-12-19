// A countdown in the Mac menu bar; the alarm sounds 10 or 5 minutes before the end and at the end.
import test from 'node:test';
import assert from 'node:assert/strict';
import {clockText, menuTitle, minutesLeft, TIMER_BEEP_MS, warnBefore, type TimerView} from '../src/shared/timer.js';
import {alarmVolume, AlarmVolume, PUBLIC_SPEAKER_VOLUME, raiseForAlarm, restoreAfterCrash, type AudioControl, type AudioRoute, type RaisedVolume} from '../src/main/timer-alarm-volume.js';
import {TimerClock, type SavedTimer} from '../src/main/timer-clock.js';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTimerHost, type TimerNative} from '../src/timer-helper/host.js';

const MIN = 60_000, HOUR = 60 * MIN;
const at = (hours: number, minutes: number) => new Date(2026, 11, 9, hours, minutes, 0, 0).getTime();

test('the menu bar counts whole minutes, rounded up, as hours and minutes', () => {
  assert.equal(minutesLeft(at(10, 0), at(7, 0)), 180);
  assert.equal(minutesLeft(at(10, 0), at(7, 0) + 1_000), 180, 'Never shows a minute less before it has passed');
  assert.equal(minutesLeft(at(10, 0), at(7, 1) + 1), 179);
  assert.equal(minutesLeft(at(7, 0), at(7, 5)), 0);
  assert.deepEqual([menuTitle(180), menuTitle(179), menuTitle(61), menuTitle(59), menuTitle(1), menuTitle(0)], ['3h 00m', '2h 59m', '1h 01m', '59m', '1m', '0m']);
  assert.equal(clockText(at(8, 5)), '08:05');
});

function clock(start: number, saved?: unknown) {
  let now = start;
  const titles: (string | null)[] = [], beeps: string[] = [], saves: SavedTimer[] = [];
  const timer = new TimerClock({now: () => now, load: () => saved, save: state => saves.push(state), show: title => titles.push(title), beep: (kind, late) => beeps.push(late ? `${kind} late` : kind)});
  return {timer, titles, beeps, saves, advance(ms: number) { now += ms; timer.tick(); }, set(ms: number) { now = ms; timer.tick(); }};
}

test('a three-hour timer counts down, beeps once at ten minutes, once at the end, and stays at 0m until stopped', () => {
  const f = clock(at(7, 0));
  assert.deepEqual(f.titles, [null], 'Nothing in the menu bar without a timer');
  f.timer.start(3 * HOUR);
  assert.equal(f.titles.at(-1), '3h 00m');
  f.advance(MIN);
  assert.equal(f.titles.at(-1), '2h 59m');
  f.advance(MIN / 2);
  assert.equal(f.titles.length, 3, 'The menu bar text changes only when the minute does');
  f.set(at(9, 50) - 1);
  assert.deepEqual(f.beeps, []);
  f.set(at(9, 50));
  assert.deepEqual([f.beeps, f.titles.at(-1), f.timer.beeping], [['warn'], '10m', true]);
  f.advance(TIMER_BEEP_MS);
  assert.equal(f.timer.beeping, false, 'The alarm sounds for at most a minute');
  f.set(at(9, 55));
  assert.deepEqual(f.beeps, ['warn'], 'The ten-minute beep comes once');
  f.set(at(10, 0));
  assert.deepEqual([f.beeps, f.titles.at(-1), f.timer.view().ended], [['warn', 'end'], '0m', true]);
  f.advance(10 * MIN);
  assert.deepEqual([f.beeps.length, f.titles.at(-1)], [2, '0m'], 'Over: it stays at 0m and does not beep again');
  assert.equal(f.timer.hush(), false);
  f.timer.stop();
  assert.deepEqual([f.titles.at(-1), f.timer.view().endsAt], [null, null]);
});

test('a short timer only beeps at the end; Stop and a click hush a beep; a new timer replaces the old one', () => {
  const f = clock(at(7, 0));
  f.timer.start(5 * MIN);
  f.set(at(7, 5));
  assert.deepEqual(f.beeps, ['end']);
  assert.equal(f.timer.hush(), true, 'A click while it beeps hushes it');
  assert.equal(f.timer.beeping, false);
  f.timer.startAt(at(8, 10));
  assert.deepEqual([f.titles.at(-1), f.timer.view().ended, f.timer.view().lastMs], ['1h 05m', false, 65 * MIN]);
  f.timer.start(30);
  f.timer.start(25 * HOUR);
  f.timer.startAt(at(7, 0));
  assert.equal(f.timer.view().endsAt, at(8, 10), 'Too short, too long or already past changes nothing');
});

test('the timer survives a restart; an end missed while it was off shows late and silently', () => {
  const first = clock(at(7, 0));
  first.timer.start(2 * HOUR);
  first.set(at(8, 55));
  const saved = first.saves.at(-1)!;
  assert.deepEqual(saved, {endsAt: at(9, 0), pausedLeft: null, warned: true, warnMs: 10 * MIN, ended: false, lastMs: 2 * HOUR});
  const again = clock(at(8, 56), saved);
  assert.deepEqual([again.titles.at(-1), again.beeps], ['4m', []], 'Restarted: it goes on without beeping the ten minutes again');
  const justOver = clock(at(9, 0) + 30_000, saved);
  assert.deepEqual([justOver.titles.at(-1), justOver.beeps], ['0m', ['end']], 'Over a moment ago: it still beeps');
  const longOver = clock(at(9, 20), saved);
  assert.deepEqual([longOver.titles.at(-1), longOver.beeps], ['0m', ['end late']], 'Over while the Mac was off: the end shows, late, without a sound');
  const hoursOver = clock(at(14, 0), saved);
  assert.deepEqual([hoursOver.titles.at(-1), hoursOver.beeps], ['0m', ['end late']], 'Hours later: still shown, late');
  const soundedBefore = clock(at(9, 0) + 30_000, {...saved, ended: true});
  assert.deepEqual(soundedBefore.beeps, ['end late'], 'Already sounded before a restart: shown again, without sounding twice');
  const forgotten = clock(at(9, 0) + 8 * 24 * HOUR, saved);
  assert.deepEqual([forgotten.titles.at(-1), forgotten.timer.view().lastMs], [null, 2 * HOUR], 'Over more than a week ago: gone, but the last length is kept');
  for (const bad of [null, 'x', {endsAt: 'soon'}, {endsAt: at(7, 0) + 30 * HOUR}, {lastMs: -5}])
    assert.equal(clock(at(7, 0), bad).titles.at(-1), null, JSON.stringify(bad));
});


test('the menu bar icon: a ring whose filled slice empties clockwise as the time runs out', async () => {
  const {countdownPixels, countdownStep, stopwatchPixels, ICON_PIXELS, ICON_STEPS} = await import('../src/main/timer-icon.js');
  const alpha = (pixels: Uint8Array, x: number, y: number) => pixels[(y * ICON_PIXELS + x) * 4 + 3]!;
  const full = countdownPixels(1), empty = countdownPixels(0), quarter = countdownPixels(0.25);
  assert.equal(full.length, ICON_PIXELS * ICON_PIXELS * 4);
  for (const pixels of [full, empty, quarter]) assert.equal(alpha(pixels, 18, 3), 255, 'The ring is always there');
  assert.deepEqual([alpha(full, 18, 18), alpha(empty, 18, 18), alpha(empty, 12, 12)], [255, 0, 0], 'Full slice, then nothing inside');
  assert.deepEqual([alpha(quarter, 23, 13), alpha(quarter, 13, 23), alpha(quarter, 13, 13)], [255, 0, 0], 'A quarter left: only the slice from twelve to three');
  assert.equal(alpha(full, 0, 0), 0, 'Corners stay clear');
  const view = (left: number | null, lastMs = 60 * MIN, ended = false) => ({endsAt: left === null ? null : at(8, 0) + left, pausedLeft: null, now: at(8, 0), ended, beeping: false, lastMs, alert: null});
  assert.deepEqual([countdownStep(view(60 * MIN)), countdownStep(view(30 * MIN)), countdownStep(view(1_000)), countdownStep(view(0, 60 * MIN, true)), countdownStep(view(null))],
    [ICON_STEPS, ICON_STEPS / 2, 1, 0, -1], 'Full at the start, half at half time, a sliver until the end, an empty ring when over, the stopwatch without a timer');
  const stopwatch = stopwatchPixels();
  assert.deepEqual([alpha(stopwatch, 18, 4), alpha(stopwatch, 18, 16), alpha(stopwatch, 18, 32), alpha(stopwatch, 12, 22), alpha(stopwatch, 0, 0)], [255, 255, 255, 0, 0],
    'The stopwatch: the button on top, the hand, the round body, empty inside, clear corners');
});

test('the first alarm comes by the timer\'s length: none under 10 minutes, 5 minutes before up to 19, 10 minutes before from 20', () => {
  assert.deepEqual([1, 9, 10, 14, 15, 19, 20, 45, 180].map(warnBefore), [0, 0, 5 * MIN, 5 * MIN, 5 * MIN, 5 * MIN, 10 * MIN, 10 * MIN, 10 * MIN]);
  for (const [length, warnAt] of [[9, null], [10, 5], [19, 14], [20, 10], [30, 20]] as const) {
    const f = clock(at(7, 0));
    f.timer.start(length * MIN);
    if (warnAt !== null) { f.set(at(7, warnAt) - 1); assert.deepEqual(f.beeps, [], `${length}: not yet`); f.set(at(7, warnAt)); }
    assert.deepEqual(f.beeps, warnAt === null ? [] : ['warn'], `${length} minutes`);
    f.set(at(7, length));
    assert.deepEqual(f.beeps, warnAt === null ? ['end'] : ['warn', 'end'], `${length} minutes, at the end`);
  }
  const old = clock(at(7, 0), {endsAt: at(7, 30), warned: false, ended: false, lastMs: 45 * MIN});
  old.set(at(7, 20));
  assert.deepEqual(old.beeps, ['warn'], 'A timer saved by an older version still gets its first alarm');
});

test('pause freezes the time left, also across a restart; resume goes on from there', () => {
  const f = clock(at(7, 0));
  f.timer.start(60 * MIN);
  f.set(at(7, 20));
  f.timer.pause();
  assert.deepEqual([f.timer.view().endsAt, f.timer.view().pausedLeft, f.titles.at(-1)], [null, 40 * MIN, '40m']);
  f.set(at(9, 0));
  assert.deepEqual([f.titles.at(-1), f.beeps], ['40m', []], 'Paused: nothing counts down and nothing sounds');
  const again = clock(at(9, 5), f.saves.at(-1));
  assert.deepEqual([again.timer.view().pausedLeft, again.titles.at(-1)], [40 * MIN, '40m'], 'Still paused after a restart');
  f.timer.resume();
  assert.deepEqual([f.timer.view().endsAt, f.timer.view().pausedLeft, f.titles.at(-1)], [at(9, 40), null, '40m']);
  f.set(at(9, 30));
  assert.deepEqual(f.beeps, ['warn'], 'The first alarm after resuming, ten minutes before the new end');
  f.timer.pause(); f.timer.stop();
  assert.deepEqual([f.timer.view().endsAt, f.timer.view().pausedLeft, f.titles.at(-1)], [null, null, null]);
});

test('alarm volume: full on the MacBook speakers, at least 25% in headphones, untouched during a call', () => {
  const route = (transport: AudioRoute['transport'], volume: number, extra: Partial<AudioRoute> = {}): AudioRoute => ({device: 7, transport, volume, muted: false, micInUse: false, ...extra});
  assert.deepEqual(alarmVolume(route('speakers', 0.3)), {volume: 1, muted: false});
  assert.deepEqual(alarmVolume(route('speakers', 0.3, {muted: true})), {volume: 1, muted: false});
  assert.equal(alarmVolume(route('speakers', 1)), null);
  assert.deepEqual(alarmVolume(route('bluetooth', 0.1)), {volume: 0.25, muted: false});
  assert.equal(alarmVolume(route('bluetooth', 0.6)), null, 'Never lowered');
  assert.deepEqual(alarmVolume(route('headphones', 0.6, {muted: true})), {volume: 0.6, muted: false});
  assert.equal(alarmVolume(route('speakers', 0.3, {micInUse: true})), null, 'On a call nothing changes');
  assert.equal(alarmVolume(route('other', 0.1)), null, 'A screen, AirPlay or USB: untouched');
});

test('alarm volume in the app: the MacBook speakers to 75%, never lowered', () => {
  const route = (transport: AudioRoute['transport'], volume: number, extra: Partial<AudioRoute> = {}): AudioRoute => ({device: 7, transport, volume, muted: false, micInUse: false, ...extra});
  assert.deepEqual(alarmVolume(route('speakers', 0.3), PUBLIC_SPEAKER_VOLUME), {volume: 0.75, muted: false});
  assert.equal(alarmVolume(route('speakers', 0.75), PUBLIC_SPEAKER_VOLUME), null);
  assert.equal(alarmVolume(route('speakers', 0.9), PUBLIC_SPEAKER_VOLUME), null, 'Louder than 75% is never lowered');
  assert.deepEqual(alarmVolume(route('speakers', 0.9, {muted: true}), PUBLIC_SPEAKER_VOLUME), {volume: 0.9, muted: false});
  assert.deepEqual(alarmVolume(route('speakers', 0.2, {muted: true}), PUBLIC_SPEAKER_VOLUME), {volume: 0.75, muted: false});
  assert.deepEqual(alarmVolume(route('bluetooth', 0.1), PUBLIC_SPEAKER_VOLUME), {volume: 0.25, muted: false}, 'Headphones as before');
  assert.equal(alarmVolume(route('speakers', 0.3, {micInUse: true}), PUBLIC_SPEAKER_VOLUME), null);
});

test('after the alarm the volume goes back exactly, unless the user changed it meanwhile', async () => {
  const fake = (start: AudioRoute) => {
    let state = {...start};
    const sets: [number, boolean][] = [];
    const control: AudioControl = {
      route: async () => ({...state}),
      set: async (device, volume, muted) => { if (device !== state.device) return null; sets.push([volume, muted]); state = {...state, volume, muted}; return {...state}; },
    };
    return {control, sets, change(next: Partial<AudioRoute>) { state = {...state, ...next}; }, get state() { return state; }};
  };
  const speakers = fake({device: 7, transport: 'speakers', volume: 0.4, muted: true, micInUse: false});
  const restore = await raiseForAlarm(speakers.control);
  assert.deepEqual([speakers.state.volume, speakers.state.muted], [1, false]);
  await restore();
  assert.deepEqual([speakers.state.volume, speakers.state.muted], [0.4, true], 'Back exactly as it was');
  const changed = fake({device: 7, transport: 'bluetooth', volume: 0.1, muted: false, micInUse: false});
  const putBack = await raiseForAlarm(changed.control);
  changed.change({volume: 0.5});
  await putBack();
  assert.equal(changed.state.volume, 0.5, 'The user turned it up meanwhile: their choice stays');
  const call = fake({device: 7, transport: 'speakers', volume: 0.2, muted: false, micInUse: true});
  await (await raiseForAlarm(call.control))();
  assert.deepEqual(call.sets, [], 'During a call the volume is never touched');
  const quick = fake({device: 7, transport: 'speakers', volume: 0.3, muted: false, micInUse: false});
  const alarm = new AlarmVolume(quick.control);
  alarm.raise(); alarm.raise(); alarm.restore();
  await alarm.close();
  assert.deepEqual([quick.state.volume, quick.sets.length], [0.3, 2], 'Silenced at once: raised once, put back once, in order');
});

test('the menu bar icon shows a pause sign while paused', async () => {
  const {countdownStep, pausePixels, ICON_PIXELS} = await import('../src/main/timer-icon.js');
  const alpha = (pixels: Uint8Array, x: number, y: number) => pixels[(y * ICON_PIXELS + x) * 4 + 3]!;
  const pause = pausePixels();
  assert.deepEqual([alpha(pause, 14, 18), alpha(pause, 22, 18), alpha(pause, 18, 18), alpha(pause, 18, 3)], [255, 255, 0, 255], 'Two bars inside the ring');
  assert.equal(countdownStep({endsAt: null, pausedLeft: 5 * MIN, now: at(8, 0), ended: false, beeping: false, lastMs: 10 * MIN, alert: null}), -2);
});

const settle = async () => { for (let round = 0; round < 6; round++) await new Promise(resolve => setImmediate(resolve)); };
function helper(start: number, options: {raised?: string; broken?: boolean; stored?: string} = {}) {
  let now = start, visible = false, stored = options.stored ?? '', raised = options.raised ?? '';
  let audio: AudioRoute = {device: 7, transport: 'speakers', volume: 0.4, muted: false, micInUse: false};
  const events: string[] = [], sounds: string[] = [], diary: Record<string, unknown>[] = [];
  const native: TimerNative = {
    alarm: on => { sounds.push(on ? 'on' : 'off'); return true; },
    log: json => { diary.push(JSON.parse(json)); },
    load: () => stored,
    save: json => { stored = json; },
    title: text => events.push(`title ${text}`),
    icon: (key, alpha, red) => events.push(`icon ${key}${red ? ' red' : ''}${alpha ? '' : ' again'}`),
    show: (width, height, focus) => { visible = true; events.push(`show ${width}x${height}${focus ? ' focus' : ''}`); },
    hide: () => { visible = false; events.push('hide'); },
    visible: () => visible,
    panel: channel => events.push(`panel ${channel}`),
    audioRoute: () => JSON.stringify(audio),
    audioSet: (device, volume, muted) => { if (device !== audio.device) return ''; audio = {...audio, volume, muted}; events.push(`volume ${volume}`); return JSON.stringify(audio); },
    loadRaised: () => raised,
    saveRaised: json => { if (options.broken) throw new Error('DISK_FULL'); raised = json; },
    awake: on => events.push(on ? 'awake on' : 'awake off'),
  };
  if (options.broken) native.audioRoute = () => { throw new Error('AUDIO_GONE'); };
  const host = createTimerHost(native, () => now);
  return {host, events, sounds, diary, get audio() { return audio; }, get stored() { return stored; }, get raised() { return raised; }, get visible() { return visible; },
    set(ms: number) { now = ms; host.tick(); }, take() { return events.splice(0); }};
}

test('the alarm opens without taking the keyboard, stays until answered, and the volume goes back', async () => {
  const f = helper(at(7, 0));
  assert.deepEqual(f.take(), ['title ', 'icon -1'], 'Without a timer: the stopwatch alone in the menu bar');
  f.host.toggle(true);
  assert.deepEqual(f.take(), ['panel opened', 'show 340x206 focus'], 'A click opens the window under it, ready for typing');
  JSON.parse(f.host.call('start', 30 * MIN));
  assert.ok(f.take().includes('hide'), 'Start closes the window');
  f.set(at(7, 20));
  await settle();
  const warn = f.take();
  for (const event of ['title 10m', 'panel beep', 'show 380x226', 'volume 0.75']) assert.ok(warn.includes(event), event);
  assert.ok(!warn.includes('show 380x226 focus'), 'The alarm never takes the keyboard');
  f.host.blurred();
  assert.equal(f.visible, true, 'A click elsewhere never closes an alarm');
  f.host.toggle(true);
  assert.ok(f.take().includes('panel hush') && f.visible, 'A click on the timer only silences it');
  await settle();
  assert.equal(f.audio.volume, 0.4, 'Silenced: the volume is back');
  JSON.parse(f.host.call('dismiss', null));
  assert.equal(f.visible, false, 'OK closes it');
  f.set(at(7, 30));
  await settle();
  const end = f.take();
  for (const event of ['title 0m', 'icon red red', 'show 380x226', 'volume 0.75']) assert.ok(end.includes(event), event);
  f.set(at(7, 30) + 500);
  f.set(at(7, 30) + 1000);
  assert.deepEqual(f.take().filter(event => event.startsWith('icon')), ['icon 0', 'icon red red again'], 'At the end the icon blinks red');
  f.set(at(7, 30) + TIMER_BEEP_MS);
  await settle();
  const quiet = f.take();
  assert.ok(quiet.includes('panel hush') && f.visible, 'After a minute: silent, but still on screen');
  assert.equal(f.audio.volume, 0.4);
  // After 5 minutes steady red, still waiting for an answer.
  f.set(at(7, 35) - 500);
  assert.equal((JSON.parse(f.host.call('state', null)) as TimerView).blinking, true, 'Still blinking just before 5 minutes');
  f.take();
  f.set(at(7, 35));
  const still = f.take();
  assert.ok(still.includes('panel state') && f.visible, 'After 5 minutes the window is told, and stays on screen');
  for (let i = 1; i <= 4; i++) f.set(at(7, 35) + i * 500);
  assert.deepEqual(f.take().filter(event => event.startsWith('icon') && !event.includes('red')), [], 'The icon stays red, without blinking');
  const waiting = JSON.parse(f.host.call('state', null)) as TimerView;
  assert.deepEqual([waiting.alert, waiting.blinking], ['end', false], 'The alarm still waits for +5, +10, +15, +30 or Stop');
  const state = JSON.parse(f.host.call('extend', 5)) as TimerView;
  assert.deepEqual([state.alert, f.visible], [null, false], '+5 answers it and closes the window');
  assert.ok(f.take().some(event => event.startsWith('icon') && !event.includes('red')), 'The icon is normal again');
  assert.equal((JSON.parse(f.stored) as SavedTimer).lastMs, 5 * MIN, 'Saved for the next start');
  assert.throws(() => f.host.call('format-disk', null), /TIMER_FORBIDDEN/);
  f.host.close();
});

test('while a timer counts down or the alarm sounds the Mac is kept awake; paused, stopped or over it may sleep', async () => {
  // On battery the Mac falls asleep by itself and the alarm would come late.
  const awake = (f: ReturnType<typeof helper>) => f.take().filter(event => event.startsWith('awake'));
  const f = helper(at(7, 0));
  assert.deepEqual(awake(f), [], 'No timer: nothing is asked of the Mac');
  f.host.call('start', 30 * MIN);
  assert.deepEqual(awake(f), ['awake on']);
  f.set(at(7, 5));
  assert.deepEqual(awake(f), [], 'Asked once, not on every tick');
  f.host.call('pause', null);
  assert.deepEqual(awake(f), ['awake off'], 'Paused: the Mac may sleep');
  f.host.call('resume', null);
  assert.deepEqual(awake(f), ['awake on']);
  f.host.call('stop', null);
  assert.deepEqual(awake(f), ['awake off']);
  f.host.call('start', 5 * MIN);
  f.set(at(7, 10));
  await settle();
  assert.deepEqual(awake(f), ['awake on'], 'Still awake while the end alarm sounds');
  f.set(at(7, 10) + TIMER_BEEP_MS);
  await settle();
  assert.deepEqual(awake(f), ['awake off'], 'Over and silent: the Mac may sleep');
  const restarted = helper(at(7, 0));
  restarted.host.call('start', 30 * MIN);
  const again = helper(at(7, 10));
  assert.deepEqual(awake(again), [], 'A fresh helper without a timer');
  restarted.take();
  restarted.host.close();
  assert.deepEqual(awake(restarted), ['awake off'], 'On quit the request is given back');
});

test('a volume left raised by a crash is put back at the next start, unless the user changed it or the output', async () => {
  const fake = (start: AudioRoute, saved: unknown = null) => {
    let state = {...start}, note = saved;
    const notes: (RaisedVolume | null)[] = [];
    const control: AudioControl = {
      route: async () => ({...state}),
      set: async (device, volume, muted) => { if (device !== state.device) return null; state = {...state, volume, muted}; return {...state}; },
    };
    return {control, notes, note: {load: () => note, save: (value: RaisedVolume | null) => { note = value; notes.push(value); }}, get state() { return state; }, get saved() { return note; }};
  };
  const speakers: AudioRoute = {device: 7, transport: 'speakers', volume: 0.4, muted: true, micInUse: false};
  const alarm = fake(speakers);
  const restore = await raiseForAlarm(alarm.control, alarm.note);
  assert.deepEqual(alarm.saved, {device: 7, transport: 'speakers', volume: 0.4, muted: true, raisedVolume: 1, raisedMuted: false}, 'Written down before the volume rises');
  await restore();
  assert.deepEqual([alarm.saved, alarm.state.volume, alarm.state.muted], [null, 0.4, true], 'Put back normally: nothing is left on disk');
  const left: RaisedVolume = {device: 7, transport: 'speakers', volume: 0.4, muted: true, raisedVolume: 1, raisedMuted: false};
  const crashed = fake({...speakers, volume: 1, muted: false}, left);
  assert.equal(await restoreAfterCrash(crashed.control, crashed.note), true);
  assert.deepEqual([crashed.state.volume, crashed.state.muted, crashed.saved], [0.4, true, null], 'After a crash: back exactly, and only once');
  const renumbered = fake({...speakers, device: 91, volume: 1, muted: false}, left);
  assert.equal(await restoreAfterCrash(renumbered.control, renumbered.note), true, 'After a restart of the Mac the speakers can have a new number');
  assert.equal(renumbered.state.volume, 0.4);
  const changed = fake({...speakers, volume: 0.6, muted: false}, left);
  assert.equal(await restoreAfterCrash(changed.control, changed.note), false);
  assert.deepEqual([changed.state.volume, changed.saved], [0.6, null], 'The user changed it meanwhile: their choice stays');
  const headphones = fake({device: 12, transport: 'bluetooth', volume: 1, muted: false, micInUse: false}, left);
  assert.equal(await restoreAfterCrash(headphones.control, headphones.note), false);
  assert.equal(headphones.state.volume, 1, 'Another output: untouched');
  for (const bad of [null, 'x', {device: 7}, {...left, volume: 3}, {...left, transport: 'moon'}]) {
    const odd = fake({...speakers, volume: 1, muted: false}, bad);
    assert.equal(await restoreAfterCrash(odd.control, odd.note), false, JSON.stringify(bad));
    assert.equal(odd.state.volume, 1);
  }
  // The whole helper: the note is there while the alarm sounds, gone after, and a left one is used at the start.
  const f = helper(at(7, 0));
  f.host.call('start', 5 * MIN);
  f.set(at(7, 5));
  await settle();
  assert.deepEqual((JSON.parse(f.raised) as RaisedVolume).volume, 0.4, 'While the alarm sounds the old volume is on disk');
  f.host.call('stop', null);
  await settle();
  assert.deepEqual([f.raised, f.audio.volume], ['', 0.4]);
  const after = helper(at(7, 0), {raised: JSON.stringify({device: 7, transport: 'speakers', volume: 0.1, muted: false, raisedVolume: 0.4, raisedMuted: false})});
  await settle();
  assert.deepEqual([after.audio.volume, after.raised], [0.1, ''], 'The helper puts a left volume back when it starts');
});

test('the alarm sounds even when the volume and the disk fail', async () => {
  const f = helper(at(7, 0), {broken: true});
  f.host.call('start', 5 * MIN);
  f.take();
  f.set(at(7, 5));
  await settle();
  const end = f.take();
  for (const event of ['panel beep', 'show 380x226', 'icon red red', 'title 0m']) assert.ok(end.includes(event), event);
  assert.equal(f.visible, true);
  const state = JSON.parse(f.host.call('extend', 5)) as TimerView;
  assert.deepEqual([state.alert, f.visible], [null, false], 'And it can still be answered');
  f.host.close();
});


test('an end noticed after the Mac slept shows "Time\'s up · … ago" without sound; the diary notes what happened', async () => {
  const f = helper(at(7, 0));
  JSON.parse(f.host.call('start', 30 * MIN));
  f.take();
  // The lid closes at 7:05 and opens at 8:00: the end at 7:30 was missed.
  f.set(at(8, 0));
  await settle();
  const view = JSON.parse(f.host.call('state', null));
  assert.deepEqual([view.alert, view.late, view.beeping], ['end', true, false], 'Late end: shown, no sound');
  assert.deepEqual(f.sounds, [], 'The alarm sound never started');
  assert.ok(!f.events.some(event => event.startsWith('volume')), 'No volume change');
  assert.ok(f.events.some(event => event.startsWith('show 380x226')), 'The alarm window opens');
  const events = f.diary.map(line => line.event);
  for (const wanted of ['helper-start', 'user-start', 'awake-on', 'end', 'awake-off']) assert.ok(events.includes(wanted), `diary has ${wanted}: ${events.join(', ')}`);
  assert.equal(f.diary.find(line => line.event === 'end')?.late, true);
  JSON.parse(f.host.call('extend', 5));
  const after = JSON.parse(f.host.call('state', null));
  assert.deepEqual([after.alert, after.late ?? false, after.endsAt], [null, false, at(8, 5)], '+5 counts from now');
});

test('an end on time plays the alarm through the Mac (not the page) and the diary notes where the sound went', async () => {
  const f = helper(at(7, 0));
  JSON.parse(f.host.call('start', 5 * MIN));
  f.set(at(7, 5));
  await settle();
  assert.deepEqual(f.sounds, ['on'], 'The native alarm started');
  const on = f.diary.find(line => line.event === 'sound-on');
  assert.deepEqual([on?.started, on?.transport, on?.micInUse], [true, 'speakers', false]);
  f.host.toggle(true);
  await settle();
  assert.deepEqual(f.sounds, ['on', 'off'], 'A click silences it');
  assert.equal(f.diary.find(line => line.event === 'sound-off')?.reason, 'silenced');
});

test('a timer that ended while the helper was off is shown at its start without breaking it', async () => {
  const stored = JSON.stringify({endsAt: at(7, 30), pausedLeft: null, warned: true, warnMs: 10 * MIN, ended: false, lastMs: 30 * MIN});
  const f = helper(at(9, 0), {stored});
  await settle();
  const view = JSON.parse(f.host.call('state', null));
  assert.deepEqual([view.alert, view.late], ['end', true]);
  assert.deepEqual(f.sounds, []);
});
