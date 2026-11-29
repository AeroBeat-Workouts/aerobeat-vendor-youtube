// @ts-check
// Local YouTube audio mirror for backfill.
//
// YouTube blocks flagged networks (campus, datacenter) with a bot check but serves home
// broadband. So popular YouTube audio is downloaded once on a home-network machine and
// kept here, the same way cookie keeps the BeatSaver mirror. A bsgen upgrade then
// regenerates from stored audio and never touches YouTube.
//
// Today the root is on a DGX Spark; the plan is to move it to a home NAS. The root is a
// single path setting, and the layout is plain files, so moving it is a copy.
//
// Layout:  <root>/audio/<videoId>/audio.<ext>   original stream, never re-encoded
//          <root>/audio/<videoId>/meta.json     id, title, uploader, duration, sha256, ...
//          <root>/state/rate.json               recent download timestamps (rate limit)

import { mkdir, readFile, writeFile, rename, readdir, rm, stat, copyFile } from "node:fs/promises";
import { join, extname } from "node:path";
import { createHash } from "node:crypto";
import { VIDEO_ID } from "./index.js";

/**
 * @typedef {object} MirrorMeta
 * @property {string} id
 * @property {string} title
 * @property {string} uploader
 * @property {number} durationSeconds
 * @property {string} file        Basename of the audio file in the entry directory.
 * @property {string} sha256
 * @property {number} bytes
 * @property {string} fetchedAt   ISO 8601
 * @property {string} ytDlpVersion
 */

/** @param {string} id */
function assertId(id) {
  if (!VIDEO_ID.test(id)) throw Object.assign(new Error(`not a YouTube video id: ${id}`), { code: "invalid_request" });
}

/** @param {{root: string}} options */
export function createYouTubeMirror({ root }) {
  /** @param {string} id */
  const dirFor = (id) => (assertId(id), join(root, "audio", id));

  return {
    root,

    /** @param {string} id @returns {Promise<(MirrorMeta & {path: string}) | null>} */
    async get(id) {
      const dir = dirFor(id);
      try {
        const meta = /** @type {MirrorMeta} */ (JSON.parse(await readFile(join(dir, "meta.json"), "utf8")));
        const path = join(dir, meta.file);
        await stat(path);
        return { ...meta, path };
      } catch {
        return null;
      }
    },

    /**
     * Store a downloaded file. Written to a temp directory and renamed into place, so a
     * crash never leaves a half entry that `get` would serve.
     * @param {string} id
     * @param {string} sourcePath
     * @param {{title: string, uploader: string, durationSeconds: number, ytDlpVersion: string}} info
     */
    async put(id, sourcePath, info) {
      const dir = dirFor(id);
      const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`;
      await mkdir(tmp, { recursive: true });
      const file = `audio${extname(sourcePath) || ".bin"}`;
      await copyFile(sourcePath, join(tmp, file));
      const bytes = await readFile(join(tmp, file));
      /** @type {MirrorMeta} */
      const meta = {
        id, title: info.title, uploader: info.uploader, durationSeconds: info.durationSeconds, file,
        sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.byteLength,
        fetchedAt: new Date().toISOString(), ytDlpVersion: info.ytDlpVersion,
      };
      await writeFile(join(tmp, "meta.json"), JSON.stringify(meta, null, 2));
      await rm(dir, { recursive: true, force: true });
      await rename(tmp, dir);
      return meta;
    },

    async list() {
      try {
        return (await readdir(join(root, "audio"))).filter((n) => VIDEO_ID.test(n)).sort();
      } catch {
        return [];
      }
    },

    /** Remove an entry (takedown). @param {string} id */
    async remove(id) {
      await rm(dirFor(id), { recursive: true, force: true });
    },
  };
}

/**
 * Hourly download cap shared by every process using the same root. Timestamps persist
 * in a file, so a restart or a second seeder cannot reset the count.
 *
 * @param {{root: string, perHour: number, now?: () => number}} options
 */
export function createHourlyLimiter({ root, perHour, now = Date.now }) {
  const file = join(root, "state", "rate.json");
  /** @returns {Promise<number[]>} */
  async function load() {
    try {
      return JSON.parse(await readFile(file, "utf8"));
    } catch {
      return [];
    }
  }
  return {
    /**
     * Take one slot if available.
     * @returns {Promise<{ok: true} | {ok: false, retryAfterMs: number}>}
     */
    async take() {
      const t = now();
      const recent = (await load()).filter((x) => t - x < 3_600_000);
      if (recent.length >= perHour) {
        return { ok: false, retryAfterMs: 3_600_000 - (t - Math.min(...recent)) };
      }
      recent.push(t);
      await mkdir(join(root, "state"), { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify(recent));
      await rename(`${file}.tmp`, file);
      return { ok: true };
    },
    async used() {
      const t = now();
      return (await load()).filter((x) => t - x < 3_600_000).length;
    },
  };
}
