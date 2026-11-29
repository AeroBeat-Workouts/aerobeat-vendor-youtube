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

## Tests

`npm test` replaces yt-dlp with a fake that writes real audio, because a live download
cannot run from our hosts. The end-to-end test in `aerobeat-e2e-testing`
(`youtube-delivered-audio.test.js`) runs it through the real pipeline, stores and API.
