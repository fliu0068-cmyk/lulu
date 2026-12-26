# Lulu local preview

The Lulu renderer shares the original `desktop/renderer/lulu.png` and 23 animated
WebP clips from the outer mini-harness repository. Clip sources and durations
are listed in `desktop/renderer/poses/manifest.json`. The material comes from
[水豚噜噜 previews](https://www.aigei.com/item/shui_tun_lu_lu_11938.html).
These files are outside the upstream MIT grant. Keep the build local until
permission for distribution is verified.

The second-generation local preview uses 21 unchanged clips and four timed
variants under `lulu/`. Only frame one's duration changes (webpmux -duration
MILLISECONDS,1). Sources 11940 and 12033 use the original manifest above,
with first-frame durations of 3400 and 4100 ms. The two additional clips
[12024](https://www.aigei.com/item/shui_tun_lu_lu_12024.html) and
[11994](https://www.aigei.com/item/shui_tun_lu_lu_11994.html) use the first
two entries of the outer `docs/lulu-assets/batch-03.json` with first-frame
durations of 4300 and 3700 ms. The same local-only restriction applies.

The local gallery also uses entries 03–15 of the same batch manifest,
unchanged, in order: side, sway, greet, jump, step, rose, shades, guitar,
tilt, spoon, tongue, roll and foam (activity-NAME.webp). Each source URL is
recorded in the outer docs/lulu-assets/batch-03.json. These clips are also
local previews, outside the upstream MIT license.

## Optional resting poses

The repository contains no artwork for the two additional poses. Use only
local files that you are allowed to process. Keep the inputs and resulting
preview outside public branches, review attachments and release packages.
This project grants no rights to redistribute third-party artwork.

Supply one or both of these transparent looping 192 × 192 animated WebP
files in a separate local directory. Align the foot line to 188 of 192.
The first frame carries the pause. Keep each later frame at its original speed.

| File | Frames | First frame | Each later frame | Total |
| --- | ---: | ---: | ---: | ---: |
| `resting-slow-look-up.webp` | 42 | 3000 ms | 100 ms | 7100 ms |
| `resting-hands-back.webp` | 31 | 4000 ms | 40 ms | 5200 ms |

From `apps/agentherd`, set `LULU_REST_PREVIEW_DIR` to that directory's
absolute path and run `pnpm --filter @agentherd/desktop build:rest-preview`.
Only the two named files are considered. Each must be a regular file of at
most 8 MiB. The build checks the animation container and frame clock.
Verify the actual decoded images and the character in the desktop window
as described in the [gallery scenario](../../../../../../../docs/spec/07-delivery.md#local-lulu-motion-gallery).

Use `pnpm --filter @agentherd/desktop build` to return to the original
catalog. The standard build neither reads the directory nor carries over
the optional assets. The outer legacy desktop is unchanged.
