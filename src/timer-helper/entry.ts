// Runs in the timer helper's JavaScriptCore (native/timer-helper.m), which provides `native`.
import {createTimerHost, type TimerNative} from './host.js';

const scope = globalThis as unknown as {native: TimerNative; lushaHost: unknown};
scope.lushaHost = createTimerHost(scope.native);
