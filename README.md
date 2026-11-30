# aerobeat-vendor-youtube

Server-side YouTube audio provider for `aerobeat-bsgen-service`. Implements the
service's provider seam (`resolve`, `audio`) with yt-dlp.

## Why server-side

Athletes play AeroBeat in a plain browser (webcam and VR, no desktop wrapper). A
browser cannot extract YouTube audio, so the service downloads it, generates charts,
and sends the audio once with the charts. The service keeps that audio at most
24 hours. Decided by Derrick on 2026-11-29; a Tauri/Electron wrapper for on-device
extraction was considered and rejected.

## Identity

The YouTube video id. URLs (`watch?v=`, `youtu.be/`, `shorts/`, `music.`) are
normalized to the bare id, so one video is one cache entry. No fuzzy matching between
similar videos.

## Limits

- Live streams are refused (`audio_unavailable`).
- Videos over 15 minutes are refused (`invalid_request`).
- Downloads over 100 MB are aborted.

## Error mapping

| yt-dlp says | Code |
| :--- | :--- |
| HTTP 429, "confirm you're not a bot" | `rate_limited` |
| Unavailable, private, removed, region-blocked | `provider_not_found` |
| Age-restricted, no audio format | `audio_unavailable` |
| Anything else | `provider_unavailable` |

## The bot check is the main operational risk

YouTube decides mainly by the network a request comes from. Tested 2026-11-29 with
yt-dlp 2026.11.23 and Node as the JS runtime:

| Host | Network | No token | With PO token (bgutil) |
| :--- | :--- | :--- | :--- |
| pico, cookie | UCF campus (AS7939), one shared address | bot check | bot check |
| spark-a | Charter home broadband (AS33363) | **metadata and audio download OK** | not needed |

So the PO token provider did not help on a flagged address, and a residential address
worked without it. Expect AWS to behave like the campus address or worse, since
datacenter ranges are flagged as a block.

Practical consequences:

- **Do the backfill downloads from the Sparks (home broadband), not AWS.** Keep popular
  YouTube audio there, like the BeatSaver mirror on cookie.
- **Live paid requests from AWS will likely need more than a token.** Options are a
  home-network relay (a Spark, or a small box at home), or a throwaway account's
  cookies. Decide once the AWS test runs.
- Keep downloads rate-limited per athlete and overall (Derrick, 2026-11-29). Guest
  sessions are limited to roughly 300 videos/hour per address, and hammering turns a
  temporary block into a long one.
- yt-dlp needs a JS runtime now (`--js-runtimes node`); the 2024 distro package is too
  old. Pin a current yt-dlp in its own environment and update it routinely.
- Label the feature experimental. Failures surface as `rate_limited` or
  `provider_unavailable`.

## Audio mirror (backfill)

Popular YouTube audio is downloaded once on the home network and kept, so bsgen
upgrades regenerate from stored audio and never contact YouTube.

- **Where:** spark-d, `~/aerobeat-audio` (approved by the Spark Center Coordinator,
  2026-11-29: CPU and network only, never GPU work there without a window). All four
  Sparks share the home Charter connection.
- **Layout:** `audio/<videoId>/audio.<ext>` (original stream, not re-encoded) plus
  `meta.json`; `state/rate.json` holds the shared hourly count.
- **Copy to spark-d from pico, chip, cookie or byte, never from another Spark.** spark-a's
  key on spark-d is deliberately locked to a Spark Center status probe, so Spark-to-Spark
  sessions only print `RANK_STATUS_UNAVAILABLE`. Don't change it.
- **Tools on spark-d:** `~/aerobeat-audio/tools/node` (Node 22) and
  `~/aerobeat-audio/tools/ytvenv` (yt-dlp 2026.11.23). Update yt-dlp routinely.
- **Set up or update a host:** from pico, `ops/setup-mirror-host.sh derrick@dgx-spark-d` (idempotent; keeps existing audio).
- **Seed:** put ids or URLs in a file, then on spark-d:
  `setsid nohup bash ~/aerobeat-audio/seed.sh $HOME/aerobeat-audio/ids.txt > seed.log 2>&1 &`
  It skips what is already stored and waits out the 120/hour cap.
- **Verified 2026-11-29:** two real videos seeded, a rerun skipped them, and the stored
  Opus audio decodes (213.06 s).

**Moving to a NAS later:** stop seeding, copy `~/aerobeat-audio/audio` and `state` to
the NAS, and pass the NAS path as `--root` (or `createYouTubeMirror({ root })`).
Nothing else references the location. Keep the downloading machine on home broadband,
whether that's the NAS itself or a Spark writing to the NAS mount.

## Tests

`npm test` replaces yt-dlp with a fake that writes real audio, because a live download
cannot run from our hosts. The end-to-end test in `aerobeat-e2e-testing`
(`youtube-delivered-audio.test.js`) runs it through the real pipeline, stores and API.

## License

The code is [MIT](LICENSE), Copyright (c) 2026 Gambit Games LLC.

Third-party files keep their own licenses:

- yt-dlp (Unlicense), an external tool installed separately.
- YouTube audio belongs to its owners and is not committed here.

AeroBeat, the AeroBeat logo and AeroBeat art are trademarks of Gambit Games LLC. The open-source license covers the code only and grants no right to use the AeroBeat name or branding; forks must use a different name.
