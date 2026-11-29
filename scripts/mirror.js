// @ts-check
// Seed or inspect the local YouTube audio mirror.
//
//   node scripts/mirror.js add <id|url> [...]   --root ~/aerobeat-audio --per-hour 120
//   node scripts/mirror.js add --file ids.txt   (one id or URL per line, # comments)
//   node scripts/mirror.js list                 --root ~/aerobeat-audio
//
// Options: --yt-dlp <path>  --js-runtime node  --cookies <file>
//
// Already-mirrored ids are skipped without contacting YouTube. When the hourly cap is
// reached the script waits for the next slot rather than hammering, so it is safe to
// leave a long list running under setsid.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createYouTubeProvider, createYouTubeMirror, createHourlyLimiter, parseVideoId } from "../src/index.js";

const argv = process.argv.slice(2);
/** @param {string} flag */
const opt = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv.splice(i, 2)[1] : undefined; };
const root = opt("--root") ?? join(homedir(), "aerobeat-audio");
const perHour = Number(opt("--per-hour") ?? 120);
const ytDlp = opt("--yt-dlp") ?? "yt-dlp";
const jsRuntime = opt("--js-runtime");
const cookiesFile = opt("--cookies");
const listFile = opt("--file");
const [command, ...rest] = argv;

const mirror = createYouTubeMirror({ root });

if (command === "list") {
  for (const id of await mirror.list()) {
    const m = await mirror.get(id);
    console.log(`${id}\t${m ? `${Math.round(m.durationSeconds)}s\t${(m.bytes / 1e6).toFixed(1)} MB\t${m.title}` : "(incomplete)"}`);
  }
  process.exit(0);
}

if (command !== "add") {
  console.error("usage: mirror.js add <id|url>... | add --file ids.txt | list   [--root DIR] [--per-hour N]");
  process.exit(2);
}

const inputs = [...rest];
if (listFile) {
  for (const line of (await readFile(listFile, "utf8")).split("\n")) {
    const t = line.replace(/#.*/, "").trim();
    if (t) inputs.push(t);
  }
}

const limiter = createHourlyLimiter({ root, perHour });
const provider = createYouTubeProvider({
  ytDlp, cookiesFile, jsRuntimes: jsRuntime ? [jsRuntime] : undefined,
  mirror, writeThrough: true, limiter, workRoot: join(root, "tmp"),
});

let added = 0, skipped = 0, failed = 0;
for (const input of inputs) {
  const id = parseVideoId(input);
  if (!id) { console.log(`  bad    ${input}`); failed += 1; continue; }
  if (await mirror.get(id)) { console.log(`  have   ${id}`); skipped += 1; continue; }
  for (;;) {
    try {
      const ref = { provider: "youtube", mapId: id };
      await provider.resolve(ref);
      const handle = await provider.audio(ref);
      await handle.dispose();
      const m = await mirror.get(id);
      console.log(`  added  ${id}  ${m?.title ?? ""}`);
      added += 1;
      break;
    } catch (error) {
      const e = /** @type {{code?: string, message?: string}} */ (error);
      if (e.code === "rate_limited" && /cap reached/.test(e.message ?? "")) {
        const mins = Number(/retry in (\d+)/.exec(e.message ?? "")?.[1] ?? 5);
        console.log(`  wait   cap of ${perHour}/h reached, sleeping ${mins} min`);
        await new Promise((r) => setTimeout(r, mins * 60_000));
        continue;
      }
      console.log(`  FAIL   ${id}  ${e.code ?? "error"}: ${(e.message ?? "").slice(0, 120)}`);
      failed += 1;
      break;
    }
  }
}
console.log(`\nadded ${added}, already had ${skipped}, failed ${failed}  (root ${root})`);
process.exit(failed ? 1 : 0);
