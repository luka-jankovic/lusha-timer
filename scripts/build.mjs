// Builds build/Lusha Timer.app: the native part for Apple silicon and Intel, the countdown and the window page bundled
// with esbuild, and an ad-hoc signature. Needs Xcode's command line tools and Node.
import {build} from "esbuild";
import {execFileSync} from "node:child_process";
import {copyFile, mkdir, readFile, rm, writeFile} from "node:fs/promises";

const app = "build/Lusha Timer.app", resources = `${app}/Contents/Resources`, page = `${resources}/timer`;
const {version} = JSON.parse(await readFile("package.json", "utf8"));
await rm(app, {recursive: true, force: true});
await mkdir(`${app}/Contents/MacOS`, {recursive: true});
await mkdir(page, {recursive: true});

execFileSync("/usr/bin/xcrun", ["clang", "-arch", "arm64", "-arch", "x86_64", "-fobjc-arc", "-O2", "-Wall", "-Wextra", "-Werror",
  "-Wno-four-char-constants", "-mmacosx-version-min=13.0", "-framework", "AppKit", "-framework", "WebKit", "-framework", "JavaScriptCore",
  "-framework", "Carbon", "-framework", "CoreAudio", "-framework", "AudioToolbox", "-framework", "IOKit", "-framework", "QuartzCore",
  "native/timer-helper.m", "native/timer-audio.c", "-o", `${app}/Contents/MacOS/Lusha Timer`], {stdio: "inherit"});

// The countdown runs in JavaScriptCore, the page in the web view (Safari 16 and later, macOS 13).
for (const [entry, outfile, platform] of [["src/timer-helper/entry.ts", "host.js", "neutral"], ["src/timer-helper/bridge.ts", "bridge.js", "browser"], ["src/renderer/timer.ts", "timer.js", "browser"]])
  await build({entryPoints: [entry], outfile: `${page}/${outfile}`, format: "iife", bundle: true, platform, target: "safari16", minify: true, legalComments: "none"});
for (const name of ["timer.html", "timer.css"]) await copyFile(`src/renderer/${name}`, `${page}/${name}`);
await copyFile("assets/icon.icns", `${resources}/icon.icns`);

await writeFile(`${app}/Contents/Info.plist`, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>com.lukajankovic.timer</string>
  <key>CFBundleName</key><string>Lusha Timer</string>
  <key>CFBundleDisplayName</key><string>Lusha Timer</string>
  <key>CFBundleExecutable</key><string>Lusha Timer</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`);
execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", app], {stdio: "pipe"});
console.log(app);
