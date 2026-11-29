// @ts-check
// YouTube provider: id parsing, error mapping, and the provider seam, with yt-dlp
// replaced by a fake that writes a real audio file. A live download cannot run here:
// YouTube serves its bot check to both pico and cookie (recorded in the README).

import assert from "node:assert/strict";
import { suite, test, expectCode } from "../scripts/run-tests.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { createYouTubeProvider, parseVideoId, classifyYtDlpError } from "../src/index.js";

const run = promisify(execFile);
const ID = "dQw4w9WgXcQ";

/**
 * Fake yt-dlp: prints metadata for --print, writes a real Ogg tone for -o.
 * @param {{duration?: number, live?: boolean, fail?: string}} [o]
 */
function fakeYtDlp(o = {}) {
  /** @type {string[][]} */
  const calls = [];
  const exec = async (/** @type {string} */ _f, /** @type {string[]} */ args) => {
    calls.push(args);
    if (o.fail) throw Object.assign(new Error("yt-dlp exited 1"), { stderr: o.fail });
    if (args.includes("--print")) {
      return { stdout: `${ID}\tTest Song\tTest Artist\t${o.duration ?? 4}\t${o.live ? "True" : "False"}\n`, stderr: "" };
    }
    const out = args[args.indexOf("-o") + 1].replace("%(ext)s", "webm");
    await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=330:duration=4", "-c:a", "libopus", "-f", "webm", out]);
    return { stdout: "", stderr: "" };
  };
  return { exec, calls };
}

suite("youtube ids");

test("bare ids and common URLs resolve; everything else is rejected", () => {
  assert.equal(parseVideoId(ID), ID);
  assert.equal(parseVideoId(`https://www.youtube.com/watch?v=${ID}&t=42`), ID);
  assert.equal(parseVideoId(`https://youtu.be/${ID}`), ID);
  assert.equal(parseVideoId(`https://music.youtube.com/watch?v=${ID}`), ID);
  assert.equal(parseVideoId(`https://youtube.com/shorts/${ID}`), ID);
  for (const bad of ["", "short", `${ID}x`, "https://vimeo.com/123", "--exec=rm"]) assert.equal(parseVideoId(bad), null, bad);
});

suite("yt-dlp failures map to published codes");

test("bot check and 429 are rate_limited, gone videos are provider_not_found", () => {
  assert.equal(classifyYtDlpError("ERROR: [youtube] x: Sign in to confirm you’re not a bot"), "rate_limited");
  assert.equal(classifyYtDlpError("HTTP Error 429: Too Many Requests"), "rate_limited");
  assert.equal(classifyYtDlpError("ERROR: Video unavailable"), "provider_not_found");
  assert.equal(classifyYtDlpError("ERROR: Private video"), "provider_not_found");
  assert.equal(classifyYtDlpError("Sign in to confirm your age"), "audio_unavailable");
  assert.equal(classifyYtDlpError("connection reset"), "provider_unavailable");
});

suite("provider seam");

test("resolve returns identity from the video id and refuses live and overlong videos", async () => {
  const meta = await createYouTubeProvider({ exec: fakeYtDlp().exec }).resolve({ provider: "youtube", mapId: `https://youtu.be/${ID}` });
  assert.equal(meta.ref.mapId, ID, "URL is normalized to the bare id");
  assert.match(meta.archiveDigest, /^[0-9a-f]{64}$/);
  await expectCode(() => createYouTubeProvider({ exec: fakeYtDlp({ live: true }).exec }).resolve({ provider: "youtube", mapId: ID }), "audio_unavailable", "live");
  await expectCode(() => createYouTubeProvider({ exec: fakeYtDlp({ duration: 3600 }).exec }).resolve({ provider: "youtube", mapId: ID }), "invalid_request", "hour-long video");
  await expectCode(() => createYouTubeProvider({ exec: fakeYtDlp().exec }).resolve({ provider: "youtube", mapId: "--exec=x" }), "invalid_request", "injection-shaped id");
});

test("audio is a plain file marked for server delivery, and dispose removes it", async () => {
  const handle = await createYouTubeProvider({ exec: fakeYtDlp().exec }).audio({ provider: "youtube", mapId: ID });
  assert.equal(handle.kind, "audio");
  assert.equal(handle.deliverAudio, true);
  await access(handle.path);
  await handle.dispose();
  await assert.rejects(() => access(handle.path), "transient audio is deleted after the job");
});

test("a cookies file is passed through, and the id is always after --", async () => {
  const fake = fakeYtDlp();
  await createYouTubeProvider({ exec: fake.exec, cookiesFile: "/secure/yt-cookies.txt" }).resolve({ provider: "youtube", mapId: ID });
  const args = fake.calls[0];
  assert.deepEqual(args.slice(args.indexOf("--cookies"), args.indexOf("--cookies") + 2), ["--cookies", "/secure/yt-cookies.txt"]);
  assert.equal(args[args.indexOf("--") + 1], ID, "the id is separated from options");
});

test("a bot-checked server surfaces rate_limited, not internal", async () => {
  const exec = fakeYtDlp({ fail: "ERROR: [youtube] x: Sign in to confirm you’re not a bot" }).exec;
  await expectCode(() => createYouTubeProvider({ exec }).resolve({ provider: "youtube", mapId: ID }), "rate_limited", "bot wall");
  void writeFile; void join;
});
