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

On 2026-11-29, both pico and cookie (home connections) got YouTube's "Sign in to
confirm you're not a bot" wall on a plain metadata request. AWS datacenter IPs are
blocked more aggressively than home IPs. In practice this provider needs:

- a cookies file from a YouTube account dedicated to the service (`cookiesFile` option),
  refreshed when it expires; and
- a current yt-dlp, updated routinely.

Using an account's cookies ties automated downloads to that account, which YouTube
may suspend. That is a product and policy decision for Derrick, not something this
code can solve. Until it is settled, YouTube requests should be expected to fail with
`rate_limited`.

## Tests

`npm test` replaces yt-dlp with a fake that writes real audio, because a live download
cannot run from our hosts. The end-to-end test in `aerobeat-e2e-testing`
(`youtube-delivered-audio.test.js`) runs it through the real pipeline, stores and API.
