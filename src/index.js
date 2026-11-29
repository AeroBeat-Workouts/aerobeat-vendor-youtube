// @ts-check
// YouTube provider for the AeroBeat generative map service. Server-side only.
//
// Athletes play in a plain browser, which cannot extract YouTube audio, so the
// service does it with yt-dlp, generates charts, and sends the audio once alongside
// them (kept at most 24 hours). Decided by Derrick, 2026-11-29.
//
// Implements the service's provider seam (resolve + audio). Identity is the YouTube
// video id; there is no fuzzy matching between similar videos.
//
// Operational note: YouTube changes break yt-dlp regularly and rate limits land on
// the server's IP. Keep yt-dlp current, and map its failures onto the published
// error codes rather than letting them surface as `internal`.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const run = promisify(execFile);

/** YouTube video ids are 11 characters of [A-Za-z0-9_-]. */
export const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** Longest track we will generate for; anything longer is not a workout song. */
export const MAX_DURATION_SECONDS = 15 * 60;

/**
 * Accept a bare id or a common YouTube URL; return the id or null.
 * @param {string} input
 */
export function parseVideoId(input) {
  if (typeof input !== "string") return null;
  const s = input.trim();
  if (VIDEO_ID.test(s)) return s;
  try {
    const url = new URL(s);
    const host = url.hostname.replace(/^(www\.|m\.|music\.)/, "");
    if (host === "youtu.be") return VIDEO_ID.test(url.pathname.slice(1)) ? url.pathname.slice(1) : null;
    if (host === "youtube.com") {
      const v = url.searchParams.get("v");
      if (v && VIDEO_ID.test(v)) return v;
      const m = /^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/.exec(url.pathname);
      if (m) return m[1];
    }
  } catch {
    /* not a URL */
  }
  return null;
}

/**
 * Map a yt-dlp failure onto the service's published error codes.
 * @param {string} stderr
 * @returns {"provider_not_found" | "provider_unavailable" | "rate_limited" | "audio_unavailable"}
 */
export function classifyYtDlpError(stderr) {
  const s = stderr.toLowerCase();
  if (/http error 429|too many requests|rate.?limit/.test(s)) return "rate_limited";
  if (/sign in to confirm you.?re not a bot|confirm you.?re not a bot/.test(s)) return "rate_limited";
  if (/video unavailable|private video|has been removed|does not exist|not available in your country|members-only|this video is no longer available|incomplete youtube id/.test(s)) {
    return "provider_not_found";
  }
  if (/age.?restricted|sign in to confirm your age|requested format is not available|no video formats/.test(s)) {
    return "audio_unavailable";
  }
  return "provider_unavailable";
}

/**
 * @param {string} code
 * @param {string} message
 */
function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * @param {object} [options]
 * @param {string} [options.ytDlp]       yt-dlp executable
 * @param {string} [options.workRoot]    where transient audio is written
 * @param {number} [options.timeoutMs]
 * @param {string[]} [options.jsRuntimes]  e.g. ["node"]. Current yt-dlp needs a JS
 *   runtime to pass YouTube's player challenges.
 * @param {ReturnType<typeof import("./mirror.js").createYouTubeMirror>} [options.mirror]
 *   Local audio mirror. Read first; a hit never touches YouTube.
 * @param {boolean} [options.writeThrough]  Store live downloads in the mirror.
 * @param {ReturnType<typeof import("./mirror.js").createHourlyLimiter>} [options.limiter]
 *   Caps live YouTube requests per hour; over the cap is `rate_limited`.
 * @param {string} [options.cookiesFile]  Netscape cookies file for an account dedicated
 *   to this service. YouTube blocks datacenter and many home IPs with a bot check
 *   ("Sign in to confirm you're not a bot") unless a signed-in session is supplied.
 * @param {(file: string, args: string[], opts: object) => Promise<{stdout: string, stderr: string}>} [options.exec]
 *   Injected for tests.
 */
export function createYouTubeProvider({ ytDlp = "yt-dlp", workRoot = join(tmpdir(), "aerobeat-youtube"), timeoutMs = 300_000, cookiesFile, jsRuntimes, mirror, writeThrough = false, limiter, exec } = {}) {
  const runner = exec ?? ((file, args, opts) => run(file, args, /** @type {any} */ (opts)));

  /**
   * @param {string[]} args
   */
  async function ytdlp(args) {
    try {
      const auth = [
        ...(cookiesFile ? ["--cookies", cookiesFile] : []),
        ...(jsRuntimes?.length ? ["--js-runtimes", jsRuntimes.join(",")] : []),
      ];
      const { stdout } = await runner(ytDlp, ["--no-playlist", "--no-warnings", ...auth, ...args], {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      });
      return String(stdout);
    } catch (error) {
      const stderr = String(/** @type {{stderr?: unknown}} */ (error).stderr ?? /** @type {Error} */ (error).message ?? "");
      throw fail(classifyYtDlpError(stderr), `yt-dlp failed: ${stderr.trim().split("\n").at(-1) ?? "unknown error"}`);
    }
  }

  /** @type {Map<string, {title: string, uploader: string, durationSeconds: number}>} */
  const lastInfo = new Map();

  async function spend() {
    if (!limiter) return;
    const slot = await limiter.take();
    if (!slot.ok) throw fail("rate_limited", `YouTube download cap reached; retry in ${Math.ceil(slot.retryAfterMs / 60000)} min`);
  }

  /** @type {string | null} */
  let versionCache = null;
  async function version() {
    if (versionCache) return versionCache;
    try {
      versionCache = String((await runner(ytDlp, ["--version"], { timeout: 30_000 })).stdout).trim();
    } catch {
      versionCache = "unknown";
    }
    return versionCache;
  }

  /** @param {string} id @param {string} title @param {string} uploader @param {number} seconds */
  function metaFrom(id, title, uploader, seconds) {
    return {
      ref: { provider: "youtube", mapId: id },
      title: title || "unknown",
      artist: uploader || "unknown",
      bpm: null,
      durationSeconds: seconds,
      difficulties: [],
      // Identity is the id and length. Mirror and live paths produce the same digest,
      // so a mirrored song and a fresh download hit the same cache entry.
      archiveDigest: createHash("sha256").update(`youtube:${id}:${seconds}`).digest("hex"),
    };
  }

  /** @param {{provider: string, mapId: string}} ref */
  function idOf(ref) {
    if (ref.provider !== "youtube") throw fail("invalid_request", `not a YouTube ref: ${ref.provider}`);
    const id = parseVideoId(ref.mapId);
    if (!id) throw fail("invalid_request", `not a YouTube video id: ${ref.mapId}`);
    return id;
  }

  return {
    /**
     * Metadata without downloading. The archive digest for YouTube is a hash of the
     * video id and duration: there is no stable archive, and the extracted audio
     * itself varies by stream, so the id is the honest identity.
     * @param {{provider: string, mapId: string}} ref
     */
    async resolve(ref) {
      const id = idOf(ref);
      const hit = mirror ? await mirror.get(id) : null;
      if (hit) return metaFrom(id, hit.title, hit.uploader, hit.durationSeconds);
      await spend();
      const out = await ytdlp(["--skip-download", "--print", "%(id)s\t%(title)s\t%(uploader)s\t%(duration)s\t%(is_live)s", "--", id]);
      const [vid, title, uploader, duration, isLive] = out.trim().split("\n").at(-1)?.split("\t") ?? [];
      if (vid !== id) throw fail("provider_unavailable", "yt-dlp returned unexpected metadata");
      if (isLive === "True") throw fail("audio_unavailable", "live streams cannot be mapped");
      const seconds = Number(duration);
      if (!Number.isFinite(seconds) || seconds <= 0) throw fail("audio_unavailable", "video has no usable duration");
      if (seconds > MAX_DURATION_SECONDS) throw fail("invalid_request", `video is ${Math.round(seconds)} s; the limit is ${MAX_DURATION_SECONDS} s`);
      lastInfo.set(id, { title: title || "unknown", uploader: uploader || "unknown", durationSeconds: seconds });
      return metaFrom(id, title, uploader, seconds);
    },

    /**
     * Download the best audio stream as-is (no re-encode; bsgen handles decoding).
     * The handle is marked deliverAudio: the browser cannot fetch YouTube audio.
     * @param {{provider: string, mapId: string}} ref
     */
    async audio(ref) {
      const id = idOf(ref);
      const hit = mirror ? await mirror.get(id) : null;
      if (hit) {
        // Mirror files are the long-lived copy: dispose must never delete them.
        return { path: hit.path, kind: /** @type {const} */ ("audio"), deliverAudio: true, sha256: hit.sha256, async dispose() {} };
      }
      await spend();
      const dir = join(workRoot, `${id}-${Date.now()}`);
      await mkdir(dir, { recursive: true });
      await ytdlp(["-f", "bestaudio", "--max-filesize", "100M", "-o", join(dir, "audio.%(ext)s"), "--", id]);
      const file = (await readdir(dir)).find((name) => name.startsWith("audio."));
      if (!file) throw fail("audio_unavailable", "yt-dlp produced no audio file");
      const path = join(dir, file);
      const bytes = await readFile(path);
      if (bytes.byteLength === 0) throw fail("audio_unavailable", "downloaded audio is empty");
      if (mirror && writeThrough) {
        const info = lastInfo.get(id) ?? (await this.resolve(ref), lastInfo.get(id));
        if (info) await mirror.put(id, path, { ...info, ytDlpVersion: await version() });
      }
      return {
        path,
        kind: /** @type {const} */ ("audio"),
        deliverAudio: true,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        async dispose() {
          await rm(dir, { recursive: true, force: true });
        },
      };
    },
  };
}

export { createYouTubeMirror, createHourlyLimiter } from "./mirror.js";
