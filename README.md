# Lusha Timer

A small countdown timer that lives in your Mac's menu bar.

- **Set it in a second.** Click the timer icon, or press **Control + Option + T** from any app. Pick a quick time, or move the end with the arrow keys or two fingers on the trackpad.
- **Hear it.** A short warning five minutes before the end, then an alarm that keeps going until you answer it. Built-in speakers go up to 75% for the alarm (never lower than you had them), headphones to at least 25%, and your volume comes back right after. During a call it stays at your volume.
- **Never miss it quietly.** If your Mac was asleep or closed when time ran out, it shows **Time's up · 25 min ago** when you come back, with a choice to add time or stop.
- **Always there.** It starts by itself when you log in.
- **Private.** No internet, no account, no tracking. Nothing leaves your Mac.

## Download and install

1. Download **Lusha-Timer.zip** from [Releases](../../releases/latest).
2. Double-click the ZIP in Downloads. **Lusha Timer** appears next to it.
3. Open Lusha Timer.
4. **First time only:** macOS says it cannot check the app, because the timer is not signed with Apple yet. Click **Done**, open **System Settings → Privacy & Security**, scroll down, click **Open Anyway** and confirm with your password. This step disappears once the app is signed.
5. Lusha Timer offers to move itself to **Applications**. Click **Move to Applications**, so it is still there after a restart.

The timer icon appears in the menu bar.

## Remove

- **Two-finger click** (or Control-click) the timer icon and choose **Remove**, or hold **Command** and drag the icon out of the menu bar.
- Then drag Lusha Timer from Applications to the Trash.

Remove stops it from starting at login and deletes its saved timer. Opening the app again brings it back.

## Build from source

You need macOS 13 or later, Xcode's command line tools (`xcode-select --install`) and Node 20 or later.

```sh
npm install
npm run build     # build/Lusha Timer.app
npm test          # unit tests for the countdown and the volume rules
npm run check     # runs the built app for about ten seconds in a test mode
npm run package   # build/Lusha-Timer.zip
```

The test mode uses its own temporary folder and a stand-in for the volume, so it doesn't touch your settings. The timer icon shows in the menu bar while it runs.

## How it's made

- `native/timer-helper.m`: the native side, in Objective-C with AppKit. Menu bar item, shortcut, window, alarm sound, keeping the Mac awake, login item and Remove.
- `native/timer-audio.c`: reads and sets the output volume with Core Audio.
- `src/timer-helper/host.ts`: the countdown. It runs inside the app in JavaScriptCore.
- `src/renderer/`: the timer window, a small HTML page in a web view.
- `src/main/` and `src/shared/`: the clock, the alarm volume rules and the menu bar icon.

No network access and nothing downloaded at run time. Zipped, the whole app is about 120 KB.

## Requirements

macOS 13 Ventura or later, on Apple silicon or Intel.

## Made by

Luka Janković

## License

MIT. See [LICENSE](LICENSE).
