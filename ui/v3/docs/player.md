# Player architecture

The shared player serves scene detail, scene lightboxes, TV, offline files, and
scoped guest playback. This guide owns its media lifetime and transition
contracts. Start with the [system overview](../../../docs/ARCHITECTURE.md#playback-and-downloads)
for transport boundaries and the [frontend architecture](architecture.md) for
state ownership. Paths in the frontend module table are relative to
[`src/components/player/`](../src/components/player/).

## Module boundaries

[scene-player.tsx](../src/components/player/scene-player.tsx) owns the stable player shell.
[use-scene-player-sources.tsx](../src/components/player/use-scene-player-sources.tsx)
coordinates selected sources and pending resumes.

TV uses this same shell through the semantic commands and scalar subscriptions
in `scene-player-controls.tsx`. Automatic activity for scene detail, online
scene lightbox, and TV is owned by `scene-activity-effects.tsx` and the
per-client coordinator in `core/scene-activity.ts`. Do not add route-owned
automatic activity mutations. Explicit marker, offline, and disabled scopes
exclude server accounting. See [TV mode](tv-mode.md) for feed ownership,
quality policy, inline presentation, and the full feature map.
The Video.js 10.6.0 packages are pinned together in [package.json](../package.json).
Their HLS adapter pins hls.js 1.7.4, which reloads a start fragment whose
request was aborted before anything buffered and cancels a pending
end-of-stream once playback leaves the end. Before 10.5 a pnpm override
supplied that version; check the adapter's hls.js pin with each upgrade.

| Module | Responsibility |
| --- | --- |
| [scene-video.tsx](../src/components/player/scene-video.tsx) | One native video element; typed direct/HLS source configuration |
| [scene-player-sources.ts](../src/components/player/scene-player-sources.ts) | Source eligibility, quality preferences, initial resume |
| [scene-player-transitions.ts](../src/components/player/scene-player-transitions.ts) | Pure seek/restart decisions and resume plans |
| [scene-player-source-url.ts](../src/components/player/scene-player-source-url.ts) | Stream URLs, clip bounds, fragments, reload nonce |
| [hls.ts](../src/components/player/hls.ts) | HLS timeline policy and engine helpers |
| [buffered-seek-preview.ts](../src/components/player/buffered-seek-preview.ts) | Coalesced, buffered frame previews during a scrub drag |
| [prepared-scrub-preview.ts](../src/components/player/prepared-scrub-preview.ts), [scrub-keyframes.ts](../src/components/player/scrub-keyframes.ts), [scrub-stream.ts](../src/components/player/scrub-stream.ts) | Remote scrub previews: keyframe stills, their index and cache, and the exact-frame preview stream |
| [scrub-timings.ts](../src/components/player/scrub-timings.ts), [scrub-timing-readout.tsx](../src/components/player/scrub-timing-readout.tsx) | Per-tier scrub time-to-display measurements and the opt-in readout |
| [use-player-transition-feedback.tsx](../src/components/player/use-player-transition-feedback.tsx) | Freeze frame, loading feedback, seek readiness |
| [player-transcode-session.ts](../src/components/player/player-transcode-session.ts), [use-player-transcode-session.ts](../src/components/player/use-player-transcode-session.ts) | Own scoped HLS leases across playback and pause; TV retains nearby leases until window eviction or exit |
| [prepare-player-source.ts](../src/components/player/prepare-player-source.ts) | Cancellable, bounded startup fetching for TV's nearby direct/HLS sources |
| [use-player-recovery.ts](../src/components/player/use-player-recovery.ts) | Native fullscreen seeking and stalled-playback recovery |
| [use-player-load-timeout.ts](../src/components/player/use-player-load-timeout.ts) | Deadline for a source that never becomes ready, including failed recovery loads |
| [use-player-loop.ts](../src/components/player/use-player-loop.ts) | Media-clock loop deadline, cancelled by pause, seek and source changes |

## Media lifetime and selection

Scene and mixed-media lightboxes use [scene-carousel.tsx](../src/components/lightbox/scene-carousel.tsx),
a YARL carousel module with three keyed image/poster slots and one persistent player above
the track. YARL's controller still
owns pointer/wheel navigation, drag offsets and swipe animations. The decoded
incoming poster stays mounted while the outgoing player keeps its visual position
and source until the actual animation finishes. Only then does the player move
to the center and load the selected scene; interrupted swipes cannot load obsolete
selections. The same player/store/video survives scenes, markers and loading
sentinels; closing the lightbox disposes that session. No media DOM is moved
between slides. Opening playback starts when media is ready; there is no timer
that pauses a video after its first playing event. A late EOF from an outgoing
scene cannot advance the new selection. Autoplay keeps the current sound state;
if Safari rejects it, the existing Play control supplies the required gesture.

`MediaLightbox` accepts image and scene slides in one ordered list. Gallery media
uses this viewer instead of a separate dialog. Images use the existing YARL Zoom
renderer and image metadata controls; only the selected image queries its details,
and only neighboring image pixels preload. Videos query details only after their
slide settles. While an image is selected the retained video is hidden, suspended,
and has no active source or keyboard shortcuts. Audio and playback rate survive
returning to a video. The idle source explicitly uses the native adapter: Video.js
otherwise infers a null source as HLS and attaches an empty MediaSource.
Touch image taps toggle metadata, image actions, navigation buttons and the
counter, leaving Close available. Image-only and mixed viewers share the tap
recognizer: double taps zoom without revealing controls, and navigation cancels
pending reveals. An outgoing scene keeps its decoded video frame during a swipe,
but its controls and metadata stop painting as soon as it becomes inactive.
Image overlay spacing belongs to the image slot so changing media kinds does
not reposition the outgoing overlay. Neither transition remounts the player.
Open action menus own Escape and arrow keys even when touch Safari leaves focus
on the document body; dismissing a menu must not also dismiss the lightbox.

Gallery pagination appends a loading slide and fetches the next page on navigation.
Errors retain that position with Retry; a changed membership signature suspends
playback until the gallery is reloaded. Dismissal uses the same lightbox history
and animation handling as scene lists, preserving the loaded gallery grid.

Gallery list cards also use this paginated viewer whenever the gallery contains
scenes, including galleries with no images. The View gallery action is available
for either media kind. Its deferred loader shares `useGalleryMediaPages` with the
detail view, starts reading on open, and cancels pending reads on close. Closing
preserves the parent list and does not refetch it. Image-only galleries retain
their image slideshow preferences and scrubbed-image starting position.

Gallery list **View options → Continue to next gallery** (also in Settings →
Interface) saves whether the viewer loops inside the opened gallery or follows
the list's filter and sort order across galleries. Continuation uses the mixed
viewer for images and scenes, including video-only galleries. It skips empty
galleries, supports backward navigation, and wraps at the ends of the matching
list. The gallery title and local media counter identify the current album.
The viewer captures the list query when opened and reads small pages independently;
closing keeps the list URL, page and scroll position. Only four media/list pages
are cached, with adjacent metadata prefetched near a boundary. Membership
signatures fence media pages, failed reads expose Retry, and closing cancels all
in-flight requests. Image slideshow timing pauses for videos and loading slots.

`playbackKey` identifies the selected scene/marker independently of media ownership.
Selection changes reset source preferences, clip offsets, poster/started latches,
zoom and recovery state before the new playback becomes active. Quality changes
within that selection retain their existing playhead/resume behavior. Pending
queries, missing scenes and OPFS reads suspend the retained player, clear its
source and release the outgoing transcode. Late query results are checked against
the selected scene. Offline resume writes flush before the shared playhead changes.

Audio and playback rate belong to the persistent media element. A held 2× gesture
keeps its touch target through automatic advance and restores the prior rate on
release. Asynchronous seeks belong to their playback/load;
obsolete work cannot resume or mute a later scene. Deferred freeze-frame JPEG
exports are also cancelled when cleared or superseded. Loop mode restarts on the
existing media just before the boundary (at most 5 ms or a quarter frame early),
reducing the interruption from native EOF and the application's restart path.
The deadline rechecks media time and respects pause, seeking, buffering, rate
changes and visibility. Native EOF remains the fallback when timers run late.
Buffered loops do not capture a frame or enter user-seek/loading feedback; a tiny
HLS timestamp gap at zero resolves to the first buffered sample, while an evicted
opening segment still uses source recovery. One clip-range effect owns marker
completion and EOF fallback, while auto-advance fires once. The explicit WebKit `canplay`
resume remains necessary. Chromium/WebKit fixtures exercise the actual lightbox
and its source machinery, but physical iPhone autoplay permission and MMS still
need device testing.

## Recovery and seeking

Recovery observes presented video frames separately from the audio clock.
Source changes, recovery and Retry retain the native video element along with
the player root and controls. A source reload has a 30-second readiness deadline,
reset after returning from the background. It gets one source retry, then stops
HLS loading and presents Retry. The deadline also covers a resume seek whose
completion event never arrives. Recovery is a fallback; it does not establish
that the underlying repeated-seek failure is resolved on physical iOS.

Audible Direct loops are not guaranteed to be seamless on Safari. A
[plain-video diagnostic on macOS 26](https://github.com/notsafeforgit/stash/actions/runs/35467017314)
measured roughly 380–400 ms between the first and next advancing frame with
audio, versus 50–70 ms muted; physical iPhone feedback also reported smoother
muted loops. Native `loop`, early seeking, `fastSeek`, a small positive seek
target and temporary muting did not reliably remove the audible delay.
[Routing through Web Audio](https://github.com/notsafeforgit/stash/actions/runs/35467312555)
also retained it. Linux browser checks do not establish this Apple media behavior.

Freeze-frame canvases start with a minimal backing buffer. Texture allocation
and synchronous GPU readback wait for playable video data, a paint and idle time
(a timer after paint where idle callbacks are unavailable). An early capture
prepares the buffer on demand. Warm-up is cancelled on departure, and an already
prepared buffer is reused without clearing a captured frame. Page mounting and
initial scrolling do not depend on this optional warm-up.

Transition plans consume plain buffered/seekable state and return an in-place
seek, engine restart, or source reload. Browser effects apply the plan; keep DOM
operations out of the planner so it remains testable without a media element.

`PositionScrubber` separates its draft position from committed seeks. A drag
temporarily pauses playback. Already-buffered frames use the main video, with
eviction checks and coalesced seeks. Outside that buffer, authenticated library
players use two further tiers: source keyframe stills for broad movement, then a
separate silent 240p H.264 HLS preview at the source frame rate for the exact
frame. Both share the normal timeline, touch precision zoom and media zoom
surface; there is no thumbnail chooser. “Generate thumbnail from current” saves
the committed main player's position as before.

The keyframe tier uses the server routes in
[keyframe previews](../../../docs/keyframe-previews.md):
`GET /scene/{id}/keyframes` (the primary file's keyframe
times in scene time, with an opaque file `version`),
`GET /scene/{id}/keyframe?t=…&v=…`, a 240p JPEG of the greatest keyframe at or
before `t` whose `X-Keyframe-Time` header names the frame returned, and
`GET /scene/{id}/keyframes/stills?v=…&t=t1,t2,…`, a batch of at most 16 exact
index times. A batch body is the JPEGs concatenated in request order;
`X-Keyframe-Times` and `X-Keyframe-Lengths` give each slot's frame time and
byte length, with 0 for a failed slot. The client slices the body into one
separate Blob per slot, never a sprite sheet, and checks that the lengths match
the slot count and body size. `scrubKeyframeURLs()` derives all three from the
same authenticated library HLS URL as `scrubStreamURL()`, keeping its
authorization parameters and dropping session and clip bounds. Offline, share
and blob players derive none. A still costs roughly 50–150 ms of server work
and 5–13 KB, against 500–800 ms before the preview stream's first frame.

The index is optional and loaded once per scene file version: after the health
gate below, or immediately on the first remote drag. A 404 or invalid response
leaves the client requesting raw target times; a 503, error or 10-second
timeout allows one retry. Lookups binary-search the greatest index time at or
before the target, within the server's 10 ms tolerance. Requests repeat the
index time and `v` exactly, so each keyframe has one canonical URL and the
browser HTTP cache can reuse its immutable response on later visits. Without an
index, responses are cached under the returned `X-Keyframe-Time`; a request for
`t` returning keyframe `k` proves every target in `[k, t]` maps to that still.
A still 404 turns the tier off for that preview; 503 backs off for its
`Retry-After` (0.5–10 seconds); three consecutive errors or 5-second timeouts
also turn it off. The preview stream is unaffected by any of these.

After 1.5 seconds of healthy main playback, background preparation requests
batches, one at a time at low fetch priority, within a budget of 64 stills per
scene. Batch composition is deterministic so the URLs stay canonical across
visits: neither the playhead nor the marker range changes it. For an index of
`n` keyframes, coverage level L has slots at positions `floor(k·n/(16·2^L))`
for k in `[0, 16·2^L)`, without positions already in lower levels (or repeated
within the level); batch b of a level is its slots `[16b, 16b + 16)`.
Preparation walks levels 0, 1, 2… over the whole file and requests only batches
with at least one slot inside the selected scene/marker range, stopping at the
first batch that would exceed the budget. Files with at most 32 keyframes use
their dense batches 0 and 1 instead. Batches whose stills are all cached are
skipped; a saturated (503) batch is retried after its back-off, and one cancelled
by yielding is requested again with the same URL. Preparation waits for the
index request, skips fully buffered scenes, honors data-saving connections, and
yields while the main video seeks or has less than eight seconds buffered ahead
(unless paused or buffered through its end); yielding also cancels its
in-flight requests. Any drag, including one inside the main buffer, pauses it.
It never starts the HLS preview session.

Without an index there are no batches: background preparation requests single
stills for the playhead and the breadth-first `scrubPreparationTimes` (at most
64 raw times), two at a time. A batch 404 likewise falls back to single
canonical stills over the index, in the same breadth-first order within the
64-still budget, and disables dense prefetch; three consecutive batch errors
or 10-second timeouts do the same.

Stills are JPEG blobs in a per-player memory cache, capped at 256 stills and
4 MiB of compressed image data; background coverage is evicted after foreground
stills, and each evicted or cleared object URL is revoked. Only the displayed
still is decoded. On each remote target, a cached still for its keyframe is
shown immediately; otherwise the nearest cached still stands in while the
keyframe is fetched. Foreground fetching is latest-wins: at most two foreground
requests are in flight, a newer target replaces any target waiting for a slot,
and a superseded response only populates the cache. Starting a drag cancels
background requests and batches it does not need.

Near the finger, dense batches cover consecutive index positions
`[16m, 16m + 16)` at normal fetch priority. A foreground miss wants the dense
batch containing the target's keyframe. A drag that slows to at most eight
keyframes per second, or dwells for 250 ms, also wants it and its neighbour in
the drag direction, so frame-level movement nearby is served from the cache. At
most one dense batch is in flight; a newer finger position replaces those still
waiting, and a fast pass over cached stills clears them. The single
`keyframe?t=` request remains for the immediate miss. When a batch lands first
it shows the target's still and cancels single requests it has answered.
Release cancels dense batches with other foreground requests. The silent video
then supplies the exact
frame as the finger dwells and replaces the still when decoded. Decoded frames
remain on screen during nearby adjustments the preview stream has buffered;
stills do not flash back over them. The still is `data-preview-kind="still"` for
the freeze frame and is not the saved cover. Release commits the selected
timestamp to the main player before the existing thumbnail action can save its
full-resolution frame.

Unbuffered fine seeks are throttled at 120 ms (leading-edge once the preview
session is warm, or immediate after a settled fast sweep), with a fixed pending
deadline; continuous movement cannot indefinitely postpone a request. The stream owns
its transcode session, never the main player's lease or audio state. Its hls.js
buffer target is four seconds ahead, capped at six, with 15 seconds behind and
a 1 MiB byte target (not a hard memory limit). Loading stops when the requested
frame arrives. The server suspends encoding approximately four seconds ahead,
wakes its segment monitor immediately on arrival and restart, serves cached
segments directly, and restarts scrub transcodes when seeking more than two
segments ahead. Source frame cadence is retained, with no B-frame reordering delay.
The preview controller waits for hls.js to finish its initial fragment append
and starting position before seeking. A native decoder error gets one deferred
media reattachment under the same preview lease. A second decoder failure or a
fatal download error disables that preview; neither restarts the main player.
HDR preview pixels are scaled to 240p at 10-bit precision and tone-mapped to SDR
using the same static software tone mapper as keyframe stills (avoiding
`tonemap_opencl`'s temporal peak/average exposure shifts across scrub seeks and
stills); the main stream's HDR mode is unchanged.
Normal 240p encoding targets 1 Mbps, or 1.5 Mbps above 30 fps, while filling that
window. It does not download a second copy of the entire video, and only a
foreground gesture starts it.

On release/cancel foreground fetching stops, including in-flight still requests;
healthy playback can resume remaining background stills. Idle MSE buffers and
encoded segments expire after 30 seconds; an unhealthy or fully buffered main
player releases an idle preview stream sooner. Compressed stills survive decoder
expiry, then expire after five minutes of paused inactivity. Navigation,
suspension, unmount and backgrounding release both immediately (the index is
kept for the same file); the server's idle reaper covers lost clients. Native
HLS has no stop-loading API and releases after each gesture completion.
Offline/share players and unavailable preview endpoints retain buffered previews
and ordinary final seeking. None of these previews becomes saved sprites or
backup artwork.

Each tier records its time to display in an in-memory ring of the latest 256
measurements, exposed as `window.__stashScrubTimings` (`entries`, `summary()`
with per-tier count/median/90th percentile, and `clear()`). Tiers are a cached
keyframe still, a fetched keyframe still, the exact frame from the preview
stream (from its target request until the decoded frame is shown) and a seek in
the main player's buffer (until `seeked`). Nothing is sent anywhere. Setting
`localStorage["stash.scrubDebug"] = "1"` adds a passive on-screen readout of the
summary to players mounted afterwards; otherwise it neither subscribes nor
renders. Use it to compare tiers on a physical phone.

Classic MSE main-stream loading is suspended during the drag; Safari MMS and
native HLS retain browser-owned loading. Release uses the normal seek policy
and restores prior playback intent; cancellation restores the original position.
A simple tap does not pause or start a preview stream.
Native seek recovery ignores an active preview, including recovery queued before
the drag started, so buffer changes during a hold cannot commit or reload it.
Releasing at a preview target still being decoded reuses the pending native seek;
it does not issue a second seek to the same time.

Touch scrubbing supports precision seeking in scene detail, both lightboxes and
TV. A 500 ms hold starts a preview without changing
the timeline scale. Precision zoom requires a further 1.2-second stationary hold
with a subtle CSS dwell ring around the thumb.
When using the small preview stream, that hold starts only after its requested
frame is decoded; streaming delays and keyframe stills, cached or fetched, do
not count toward it, and touch micro-jitter within the dwell slop does not
trigger new remote seeks that would reset the hold. Each further zoom requires
another 1.2-second pause;
the movement allowance tightens to 2 px at 4× and 1 px from 16× onward, so fine
adjustments restart the dwell. Each new window anchors its dwell at the current
finger position. Each dwell narrows the visible range
fourfold, capped at 60 seconds on entry and one second at maximum precision.
Markers and buffered ranges follow the same window; a fine-seeking readout shows
milliseconds above the thumb. The standard playback clock and TV clock follow
the same draft position during a drag, including while a frame is decoding or
the target is not buffered. Release commits once and restores the full timeline;
cancellation or a scene/marker change disposes the gesture. Mouse and keyboard input retain
the full scale. Zoom steps request a short vibration where supported; Safari on
iOS has no standard vibration API, so its feedback is visual.

Explicit play and pause commands share user intent across scene detail,
lightboxes, TV and OS media controls. Ordinary pause/resume delegates to native
playback without adjusting media time or observing frames to correct the browser's
clock. Play remains in the input gesture and handles cancellation by a newer
pause or seek. Marker replay and temporary scrub pauses retain their own seek
behavior. Browser tests verify pause/resume does not introduce seeks or reloads.

## Playback invariants

- Scene time is absolute. A clip's media time is relative to its segment-aligned
  origin; convert only at the media seek boundary.
- The player root and native video element survive source changes, including
  direct/HLS engine switches. `SceneVideo` configures Video.js’s packaged
  `HlsJsVideo` through a typed source, with an explicit MIME type for direct files.
  Retain playhead, paused state and playback rate through the pending-resume path,
  including WebKit’s explicit resume after `canplay`.
- Autoplay rejection leaves the player paused with its audio state intact.
  The user can press Play to authorize audible playback. Animation delays,
  source-change aborts and obsolete requests must not change the audio state.
- Buffered seeks stay in place. Distant desktop HLS seeks can flush the engine;
  iOS ManagedMediaSource and clipped playlists use source reloads.
- Every forced reload changes the URL, even a repeated target at zero.
- Clip URL bounds stay fixed through quality changes so earlier portions remain
  reachable. Retain freeze-frame masking and native fullscreen behavior.
- Temporary press-and-hold speed belongs to the current player. Release restores
  its previous rate while the media is attached. Scene/marker navigation in the
  lightbox retains the gesture with the player. If the owning viewer unmounts
  mid-hold, cleanup must clear the gesture without sending playback commands to
  a detached store.
- Touch scene lightboxes pass their history-aware dismissal callback into the
  player. Close occupies the right end of the playback row and remains subtly
  visible and tappable when playback controls fade. It has one stable 44px target;
  the fading controls and gradient are separate, so Close has no invisible or
  inert ancestor. Close captures pointer and focus activity before Video.js's
  native container listeners can reveal controls and consume Safari's first tap;
  its normal click remains the sole dismissal handler for touch and keyboard.
  Hidden playback controls, including the central play and skip buttons, remain
  inert and let taps through to the gesture surface. A single tap reveals controls
  without changing playback or audio; a rapid double tap zooms without revealing
  them. Visible buttons accept every tap immediately, while double taps on the
  surrounding video or control-bar gaps still zoom.
  Time and available PiP/Cast controls sit above a full-width timeline, preserving
  scrubbing space and direct speed, quality, playback-mode, fullscreen, and Close
  access with 44px targets.
  Mobile slides fill the viewport; control padding respects the home indicator
  and landscape display cutouts.
  Pending/error slides provide bottom dismissal until a player is available.
  Desktop retains the lightbox toolbar and Escape behavior. The timeline has a
  centered 32px hit area, allowing clicks above and below the visible track.
  Visible desktop control-bar gaps absorb stray clicks without toggling playback.

## Platform integrations

`PlatformMediaEffects` binds the active Video.js store to Media Session and
screen wake locks. OS seeks use the same offset/clip-aware seek callback as the
player timeline. The most recently started player owns metadata and actions;
paused previews and stale cleanup cannot replace a newer owner. Session state
clears on suspension/unmount. Wake locks cover visible, local playback only,
release on pause/end/PiP/casting/hidden state, and handle late requests and browser
refusal without interrupting playback. Visibility return can reacquire a lock.
AirPlay uses Video.js 10's `AirPlayButton` and built-in HLS AirPlay bridge; PiP
uses its existing feature store. Unavailable controls stay hidden, and local
blob media disables remote playback. Receivers must be able to fetch the source.

## Resolution defaults

Online players remember a quality choice as a resolution ceiling on the shorter
edge, including portrait video. The shared selector prefers compatible direct
playback, remux, then remux with AAC audio when the original fits. Otherwise it
chooses the highest advertised transcode within the limit. Unknown dimensions
cannot establish that an original fits. If no source satisfies the limit, the
player requires an explicit source choice instead of silently exceeding it.

A manual source selection applies exactly to the current item; its resolution
becomes the ceiling for later online items. Storage uses resolution enums, with
a narrowly scoped upgrade reader for older v3 display-label preferences. TV has
its own saved ceiling and does not overwrite the ordinary player's preference.
Codec recovery respects either ceiling without changing it.

Offline downloads have a separate saved ceiling. Compatible originals within it
use video codec copy. Resize and compatibility transcodes preserve smaller
dimensions and use the shorter edge for landscape and portrait files across
H.264, HEVC and AV1. Downloaded blobs play as saved; an online preference cannot
resize them or prevent offline playback.

Server settings for maximum generated and streaming transcode sizes limit
encoded outputs; they do not resize direct or remuxed streams. Generated copies
and hardware scaler limits must not upscale smaller originals. Encoder quality
and bitrate controls remain encoding parameters, not playback resolution tiers.

## Backend streaming boundary

[`Scene.sceneStreams`](../../../internal/api/resolver_model_scene.go) supplies
the native direct and segmented source catalogue. The duplicate `sceneStreamsV3`
field, legacy root query and parallel upstream catalogue are removed. Native
queries use this field directly; shared/offline players retain the same source
shape. The [stream service](../../../internal/manager/scene.go) preserves real
source MIME types, resolution limits and codec/GOP checks.
[Scene routes](../../../internal/api/routes_scene.go) expose the native HLS
endpoint families by default, under the normal media authentication boundary.

[pkg/ffmpeg/stream_v3_segmented.go](../../../pkg/ffmpeg/stream_v3_segmented.go)
owns the v3 stream variants, FFmpeg pipeline and segment serving.
Full-scene playlists expose scene time, while clipped playlists
are relative to the segment-aligned clip origin. Media-sequence numbers identify
segments; they are not a browser playback-time offset.

[stream_v3_encoding.go](../../../pkg/ffmpeg/stream_v3_encoding.go) shares the
transcode's H.264 level and delivery budget with its master playlist. Original
resolution retains the source dimensions and frame rate, with a bounded video
bitrate (24 Mbps for UHD up to 30 fps, 36 Mbps above 30 fps). The encoder can
reduce detail to meet that ceiling; original files and codec-copy streams remain
unchanged. UHD at 60 fps uses Level 5.2. Bandwidth includes the one-second VBV
burst allowance and AAC instead of advertising the input file's average bitrate.

[stream_v3_hevc.go](../../../pkg/ffmpeg/stream_v3_hevc.go) adds HDR-preserving
HEVC Main 10 HLS for sources with HLG/PQ metadata and a hardware encoder that
passes the separate 10-bit capability test. Its scaler retains 10-bit pixels;
the playlist declares the source range and the output HEVC level. UHD at 60 fps
uses level 5.1 and a 24 Mbps video peak. The client offers this path only on an
HDR video display with HEVC Main 10 support in its active MSE/MMS engine.
Direct/remux still takes priority, and resolution ceilings apply to both
transcodes. The H.264 rendition tone maps HDR to SDR for compatibility.

Quality menus in the regular player and TV show one rendition per resolution.
The capability-filtered catalog selects HDR when available; SDR renditions stay
in the internal catalog for decoding recovery. If recovery selects SDR, its row
is shown and checked instead of the HDR row at that resolution. This does not
change the saved resolution ceiling, rebuild the player or manufacture HDR from
SDR sources. Direct/remux playback still takes precedence when usable.

`SceneVideo` retains 10 seconds behind playback, targets 30 seconds ahead and
limits forward buffering to 60 seconds. The 60 MiB byte target is not a strict
memory limit: hls.js takes the larger byte-derived or minimum-time target.
Explicit back-buffer eviction avoids retaining an entire played 4K video until
Safari is forced to reclaim it. The long HLS browser test checks actual buffered
ranges beyond 100 seconds, rather than asserting configuration values.

[stream_v3_session.go](../../../pkg/ffmpeg/stream_v3_session.go) isolates encoder
sessions between players, markers, and tabs. Released sessions reject late
segment requests so an aborted fetch cannot resurrect an evicted encoder.
Client transcode leases are separate from the reload nonce used to force a
source URL change.

Segments from different FFmpeg runs can share a playback session's cache.
Per-track PTS normalization, nonnegative encoder timestamps, frame-count
keyframes, and the child MP4 muxer's scene-time offset must remain compatible
across restarts. [The backend HLS constraints](../../../CLAUDE.md#frontend-uiv3)
record the encoder details and previous iOS regression.
[stream_v3_timestamps_test.go](../../../pkg/ffmpeg/stream_v3_timestamps_test.go)
checks fragment decode timestamps and decoded frames across restarted runs.
Run the relevant media tests when changing this pipeline, and verify physical
iOS playback separately from Linux Chromium/WebKit fixtures.


A file with video never plays as audio alone. When `canPlayType` rules out the
file's video codec, the direct stream is not offered and the player starts on the
H.264/AAC HLS transcode. Chrome and Firefox without an HEVC decoder are the
common case: they would otherwise play the direct stream's audio with no picture
and no media error. A browser can also over-report a codec. If a direct source
then reaches its metadata with no video dimensions, the player treats it as a
decoding failure.

Native decoding or unsupported-format errors on a direct source fall back to the
available H.264/AAC HLS source. This uses the normal source transition, preserves
position and playback intent, and leaves the saved quality preference unchanged.
The fallback also stays within the active TV or ordinary-player resolution ceiling.
Network errors and revoked share requests do not trigger this codec fallback.
[player-codec-fallback.browser.ts](../tests/browser/player-codec-fallback.browser.ts)
plays an HEVC fixture in Chromium, which has no HEVC decoder, with and without an
over-reported `canPlayType`.
