// Packs build/Lusha Timer.app into build/Lusha-Timer.zip, the file on the releases page. ditto keeps the signature,
// links and permissions the way Finder's Compress does. Run npm run build first.
import {execFileSync} from "node:child_process";
import {existsSync, rmSync} from "node:fs";

const app = "build/Lusha Timer.app", archive = "build/Lusha-Timer.zip";
if (!existsSync(app)) throw new Error(`${app} is missing: run npm run build first`);
rmSync(archive, {force: true});
execFileSync("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, archive], {stdio: "pipe"});
console.log(archive);
