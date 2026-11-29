// @ts-check
// Mirror store, hourly limiter, and the provider's mirror-first behaviour.

import assert from "node:assert/strict";
import { suite, test, expectCode } from "../scripts/run-tests.js";
import { mkdtemp, writeFile, access, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createYouTubeMirror, createHourlyLimiter, createYouTubeProvider } from "../src/index.js";

const run = promisify(execFile);
const ID = "dQw4w9WgXcQ";
const tmp = () => mkdtemp(join(tmpdir(), "yt-mirror-"));

function fake() {
  /** @type {string[][]} */
  const calls = [];
  const exec = async (/** @type {string} */ _f, /** @type {string[]} */ args) => {
    calls.push(args);
    if (args.includes("--version")) return { stdout: "2026.11.23\n", stderr: "" };
    if (args.includes("--print")) return { stdout: `${ID}\tSong\tArtist\t4\tFalse\n`, stderr: "" };
    const out = args[args.indexOf("-o") + 1].replace("%(ext)s", "webm");
    await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=330:duration=4", "-c:a", "libopus", "-f", "webm", out]);
    return { stdout: "", stderr: "" };
  };
  return { exec, calls };
}

suite("mirror store");

test("put then get round-trips, with sha256 and metadata", async () => {
  const root = await tmp();
  const m = createYouTubeMirror({ root });
  const src = join(root, "x.webm");
  await writeFile(src, "audio-bytes");
  const meta = await m.put(ID, src, { title: "T", uploader: "U", durationSeconds: 4, ytDlpVersion: "v" });
  assert.equal(meta.file, "audio.webm");
  const got = await m.get(ID);
  assert.equal(got?.sha256, meta.sha256);
  assert.deepEqual(await m.list(), [ID]);
  assert.equal(await m.get("aaaaaaaaaaa"), null);
  await m.remove(ID);
  assert.equal(await m.get(ID), null);
});

test("ids that are not YouTube ids are refused, so no path escapes the root", async () => {
  const m = createYouTubeMirror({ root: await tmp() });
  await expectCode(() => m.get("../../etc/xx"), "invalid_request", "traversal id");
});

test("no temp directories are left behind", async () => {
  const root = await tmp();
  const m = createYouTubeMirror({ root });
  const src = join(root, "x.webm");
  await writeFile(src, "a");
  await m.put(ID, src, { title: "T", uploader: "U", durationSeconds: 4, ytDlpVersion: "v" });
  assert.deepEqual(await readdir(join(root, "audio")), [ID]);
});

suite("hourly limiter");

test("caps per hour, persists across instances, and frees slots after an hour", async () => {
  const root = await tmp();
  let t = 1_000_000;
  const a = createHourlyLimiter({ root, perHour: 2, now: () => t });
  assert.equal((await a.take()).ok, true);
  assert.equal((await a.take()).ok, true);
  const b = createHourlyLimiter({ root, perHour: 2, now: () => t });
  const blocked = await b.take();
  assert.equal(blocked.ok, false, "a second process sees the same count");
  t += 3_600_001;
  assert.equal((await b.take()).ok, true);
});

suite("provider with mirror");

test("a mirror hit never calls yt-dlp, and dispose keeps the file", async () => {
  const root = await tmp();
  const mirror = createYouTubeMirror({ root });
  const src = join(root, "x.webm");
  await writeFile(src, "audio-bytes");
  await mirror.put(ID, src, { title: "T", uploader: "U", durationSeconds: 4, ytDlpVersion: "v" });
  const f = fake();
  const p = createYouTubeProvider({ exec: f.exec, mirror });
  const meta = await p.resolve({ provider: "youtube", mapId: ID });
  const h = await p.audio({ provider: "youtube", mapId: ID });
  await h.dispose();
  await access(h.path);
  assert.equal(f.calls.length, 0, "no YouTube contact");
  assert.equal(meta.durationSeconds, 4);
});

test("mirror and live paths give the same identity digest", async () => {
  const root = await tmp();
  const live = await createYouTubeProvider({ exec: fake().exec }).resolve({ provider: "youtube", mapId: ID });
  const mirror = createYouTubeMirror({ root });
  const src = join(root, "x.webm");
  await writeFile(src, "a");
  await mirror.put(ID, src, { title: "Song", uploader: "Artist", durationSeconds: 4, ytDlpVersion: "v" });
  const mirrored = await createYouTubeProvider({ exec: fake().exec, mirror }).resolve({ provider: "youtube", mapId: ID });
  assert.equal(mirrored.archiveDigest, live.archiveDigest);
});

test("write-through stores a live download; the limiter refuses past the cap", async () => {
  const root = await tmp();
  const mirror = createYouTubeMirror({ root });
  const limiter = createHourlyLimiter({ root, perHour: 2 });
  const p = createYouTubeProvider({ exec: fake().exec, mirror, writeThrough: true, limiter, workRoot: join(root, "w") });
  await p.resolve({ provider: "youtube", mapId: ID });
  const h = await p.audio({ provider: "youtube", mapId: ID });
  await h.dispose();
  assert.ok(await mirror.get(ID), "stored in the mirror");
  const other = createYouTubeProvider({ exec: fake().exec, limiter });
  await expectCode(() => other.resolve({ provider: "youtube", mapId: "aaaaaaaaaaa" }), "rate_limited", "over the hourly cap");
});

test("the JS runtime option reaches yt-dlp", async () => {
  const f = fake();
  await createYouTubeProvider({ exec: f.exec, jsRuntimes: ["node"] }).resolve({ provider: "youtube", mapId: ID });
  const a = f.calls[0];
  assert.equal(a[a.indexOf("--js-runtimes") + 1], "node");
});
