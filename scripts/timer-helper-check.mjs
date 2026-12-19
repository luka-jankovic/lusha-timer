// Self-check of the built menu bar timer helper (build/Lusha Timer.app, after scripts/build.mjs). It runs the helper with
// its own temporary data folder, the window off screen, no shortcut and a stand-in for the Mac's volume, then
// reads what the helper saw. The timer's icon shows in the menu bar for about ten seconds. An argument checks another
// copy: node scripts/timer-helper-check.mjs "path/to/Lusha Timer.app"
import {execFile} from "node:child_process";
import {execFileSync} from "node:child_process";
import {existsSync, mkdtempSync, readFileSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

const data = mkdtempSync(join(tmpdir(), "lusha-timer-check-")), probe = join(data, "probe.json");
writeFileSync(join(data, "timer.json"), JSON.stringify({endsAt: Date.now() + 10 * 60_000 + 1500, pausedLeft: null, warned: false, warnMs: 10 * 60_000, ended: false, lastMs: 30 * 60_000}));
const helperApp = process.argv[2] ?? "build/Lusha Timer.app";
const full = "volume 0.75 on";
// As if the helper had crashed while an alarm had the volume raised from 15% to 40% (the stand-in's volume at the start).
writeFileSync(join(data, "timer-volume.json"), JSON.stringify({device: 7, transport: "speakers", volume: 0.15, muted: false, raisedVolume: 0.4, raisedMuted: false}));
// What the Mac itself says while the timer counts down: is it asked to stay awake?
let assertions = "";
setTimeout(() => { try { assertions = execFileSync("/usr/bin/pmset", ["-g", "assertions"], {encoding: "utf8"}); } catch { assertions = ""; } }, 1500);
await new Promise((resolve, reject) => execFile(`${helperApp}/Contents/MacOS/Lusha Timer`, [], {env: {LUSHA_TIMER_PROBE: probe, LUSHA_TIMER_DATA: data, HOME: process.env.HOME}, timeout: 45_000}, error => error ? reject(error) : resolve()));
const seen = JSON.parse(readFileSync(probe, "utf8"));
const results = [];
const check = (name, test) => { let ok = false; try { ok = test(); } catch { ok = false; } results.push(ok); console.log(`${ok ? "OK  " : "FAIL"} ${name}`); };
const look = name => JSON.parse(seen[name]);
check("the page has the timer bridge", () => seen.bridge === "object,function");
check("sound may start without a click (the alarm comes by itself)", () => seen.audio === "running");
check("at ten minutes left the menu bar shows 10m", () => seen["warn-native"].title === " 10m");
check("the alarm window opens (bigger) without taking the keyboard", () => seen["warn-native"].visible && seen["warn-native"].events.includes("show 380x226"));
check("a volume left raised by a crash is put back first (15%)", () => { const e = seen["warn-native"].events; return e.includes("volume 0.15 on") && e.indexOf("volume 0.15 on") < e.indexOf(full); });
check("while it counts down the Mac is asked to stay awake", () => seen["warn-native"].events.includes("awake on") && /PreventUserIdleSystemSleep[^\n]*Lusha timer is counting down/.test(assertions));
check("the speakers go up to 75%", () => seen["warn-native"].events.includes(full));
// The alarm plays through the Mac's own sound system (a stand-in here, so the check stays silent).
check("the alarm sound starts in the helper itself, not in the page", () => seen["warn-native"].events.includes("alarm on"));
check("it says 10 min left with OK, red frame blinking", () => { const v = look("warn"); return v.alarm && v.title === "10 min left" && v.ok && !v.extend; });
check("OK closes it; the volume goes back to 15%", () => look("ok").alert === null && !seen["ok-native"].visible && seen["ok-native"].events.includes("volume 0.15 on"));
check("after OK the window is the setter again, reset hidden while the timer runs", () => { const v = look("after-ok"); return !v.alarm && v.reset === "hidden"; });
check("without a timer reset shows, dimmed until something changes; reset goes back", () => { const v = look("stopped"); return !v.hidden && v.before === true && v.afterChip === false && v.afterReset === true && v.line === ""; });
check("Stop leaves the stopwatch alone in the menu bar, and the Mac may sleep again", () => seen["stop-native"].title === "" && seen["stop-native"].events.some(event => event === "icon -1") && seen["stop-native"].events.includes("awake off"));
check("at the end: Time's up with +5 to +30 and Stop", () => { const v = look("end"); return v.alarm && v.title === "Time's up" && v.extend && !v.ok; });
check("the menu bar icon blinks red at the end", () => seen["end-native"].events.filter(event => event === "icon red").length >= 2 && seen["end-native"].title === " 0m");
// "normal again" is the icon the timer last showed after +5, not every blink before it.
check("+5: five more minutes, icon normal again", () => look("extend").alert === null && seen["extend-native"].title === " 5m" && seen["extend-native"].events.filter(event => event.startsWith("icon ")).at(-1) !== "icon red");
// The first click on an alarm that opened without the keyboard silences it.
check("the alarm takes the very first click, even without the keyboard", () => { const v = look("first-click"); return seen["first-click-key"] === false && seen["first-click-native"].events.includes("alarm off") && v.beeping === false && v.alert === "end"; });
const macos = Number(execFileSync("/usr/bin/sw_vers", ["-productVersion"], {encoding: "utf8"}).split(".")[0]);
check(`Remove looks like the Mac's (${macos >= 26 ? "glass" : "frosted"} bubble)`, () => seen["remove-native"].events.includes(macos >= 26 ? "remove glass" : "remove frost"));
check("only known commands are accepted", () => String(seen.forbidden).includes("TIMER_FORBIDDEN"));
const saved = JSON.parse(readFileSync(join(data, "timer.json"), "utf8"));
check("no diary unless asked for", () => !existsSync(join(data, "diary")));
check("the timer is saved for a restart", () => typeof saved.endsAt === "number" && saved.warnMs === 0 && saved.lastMs === 5 * 60_000);
check("no volume note is left once the alarm is answered", () => !existsSync(join(data, "timer-volume.json")));
console.log(results.every(Boolean) ? "ALL OK" : "SOME FAILED");
process.exitCode = results.every(Boolean) ? 0 : 1;
