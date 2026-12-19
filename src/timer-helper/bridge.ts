// Runs first in the timer helper's web view: gives the timer page (src/renderer/timer.ts) its `lushaTimer` bridge
// over the helper's message channel. Only the helper's own page is loaded there.
type Channel = 'state' | 'opened' | 'beep' | 'hush';
const listeners: Record<Channel, ((value: never) => void)[]> = {state: [], opened: [], beep: [], hush: []};
const channel = (window as unknown as {webkit: {messageHandlers: {timer: {postMessage(body: unknown): Promise<string>}}}}).webkit.messageHandlers.timer;
const on = (name: Channel) => (listener: (value: never) => void) => { listeners[name].push(listener); };
Object.defineProperty(window, 'lushaTimer', {value: Object.freeze({
  call: (action: string, value?: number) => channel.postMessage({action, value: value ?? null}).then(json => JSON.parse(json)),
  onState: on('state'), onOpened: on('opened'), onBeep: on('beep'), onHush: on('hush'),
})});
Object.defineProperty(window, '__lushaTimerEmit', {value: (name: Channel, value: never) => { for (const listener of listeners[name] ?? []) listener(value); }});
