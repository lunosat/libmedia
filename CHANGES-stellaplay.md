# lunosat/libmedia — changes for StellaPlay

Fork of [zhaohappy/libmedia](https://github.com/zhaohappy/libmedia) (LGPL-3.0-or-later), based on the `v1.4.0` tag.
Versions are tagged `1.4.0-sp.N`. Every modified file carries a "Modified for StellaPlay" notice in its header.
The WebAssembly decoders are FFmpeg builds configured with `--enable-gpl --enable-version3`, so they are
GPL-3.0-or-later; their source (FFmpeg from [zhaohappy/FFmpeg](https://github.com/zhaohappy/FFmpeg), branch
`libmedia7.0`, plus the patches and scripts in this repository) is attached to every release.

## 1.4.0-sp.15 (2027-01-01)

Fixes of the official repository that matter to files of our catalogue, picked one by one (see the commits for their
origin), and three of our own found while testing them with real files.

### AVI

- **H.264 in AVI plays.** A file without the configuration in its header (every H.264 AVI we have) failed with "memory
  access out of bounds". It is marked as Annex B, and the profile and the level come from the first packet with an SPS,
  so WebCodecs can take it too (official: a stream with SPS counts as an access point). Except in Safari, which gives
  the frames out of order and has no pts to sort them by here: it keeps the WebAssembly decoder.
- **Seeking with MP3 cut between chunks.** When a chunk ended no frame the packet was filled again without being
  cleaned, and the video after it kept the time of the sound: the seek waited for a time past the end (73 of 108 seeks
  in one file).
- **Files cut short, or without their index, open and play** (from the official ba44a597). `seek()` in them returns
  `OPERATE_NOT_SUPPORT` and the playback goes on from where it was.
- **WAVE_FORMAT_EXTENSIBLE** sound (5.1 PCM and AC-3) and **DTS** timing (official).

### Matroska

- **Tracks compressed with zlib** (official, with `fflate`, loaded only when needed: a new chunk, `861.avplayer.js`). A damaged block is
  skipped; it ended the whole playback.

### Player

- **The picture was narrower than it should be with WebCodecs** when the frames have padding (1088 lines for 1080, 258
  for 240 in the software decoder of Chrome): the layout used the coded size, and now uses the visible one.
- **`stop()` no longer waits for a read that never returns**, also for the file of the external audio (official, plus
  the external audio).
- **A seek before a sound that starts late** no longer waits for it (official).

## 1.4.0-sp.14 (2027-01-01)

### Changing the audio track while playing (`selectAudio`, files with several tracks)

- **The new track goes on exactly where the old one stopped.** The packets kept of the tracks that are not playing are
  now dropped up to the last one given to the decoder, instead of by the clock in the stats. Without threads the stats
  are not shared with the demuxer: nothing was ever dropped (memory grew with the time played) and a track started from
  the beginning of what was kept, seconds late. With threads it could be up to 2 s late after a TrueHD track.
- **No wait for the read under way.** The change stopped the demuxer after the read in course with the decoder on hold: a
  slow source (custom loader) meant silence, and a pull answered during that wait was answered twice, which hung the
  player ("Cannot read properties of undefined (reading 'reply')").
- **Packets of the old track never reach the new decoder** (up to 64 when leaving TrueHD: decoding errors).
- The decoder is downloaded before anything changes, so the sound goes on meanwhile; if it cannot be downloaded or
  opened, `selectAudio` now rejects and the player's status is restored.
- A pull that was waiting takes the first packet kept of the new track, not the next one read.

## 1.4.0-sp.13 (2026-12-31)

- **Matroska: seeking in files with Tags after the Cues.** The header reader followed the seek head one element at a
  time and stopped when the element it followed was the last one of the file. With Tags (or Attachments, Chapters) after
  the Cues but listed before them, the cues were never read: a seek went to the only cluster known, the first one, and
  everything up to the target was read and decoded (20 s to resume at 0:41 of a 720p file, over a minute further on).
  Every element of the seek head is now read, a second seek head adds to the first one, and the first cluster stays the
  first one when others are met on the way.
- **Matroska: cut files open.** A seek head entry past the end of the file, or an element cut by it, failed the whole
  file; it is now skipped and the file plays (without an index, so a seek still reads from the start).

## 1.4.0-sp.12 (2026-12-27)

### ASF: Windows Media files (.wmv, .asf, .wma)

- **New demuxer `IAsfFormat`** (`AVFormat.ASF`, `ENABLE_DEMUXER_ASF`; extensions `asf`, `wmv`, `wma`). The parsing is in
  `formats/asf/AsfDemuxer.ts`, plain TypeScript that runs in Node: fragmented media objects, multiple and compressed
  payloads, padding, audio spread, preroll, streams described only in the header extension, pixel aspect ratio,
  language. The format is recognized by its GUID, so a WMV named `.mp4` opens too. ASF is never sent to MSE.
- **Seeking** goes to the keyframe at or before the target with the Simple Index Object, or without it by a search over
  the data packets, and starts reading early enough to have the audio of the target. The duration of cut files and
  live captures is measured from their last packets instead of the header.
- **DRM**: files with a Content Encryption object, or streams marked as encrypted, are refused when opening with the new
  `errorType.DRM_PROTECTED` (-11).
- **WMV3 and VC-1 with B-frames**: ASF stores decoding times only, so these take the path without pts that AVI uses. The
  wasm video decoder now recognizes B and BI frames of WMV3 and VC-1 as it did for MPEG-4 Part 2: the ones it skips
  (after a seek, or to catch up) no longer shift the times of the frames after them.
- **New wasm targets in CI**: `wmv` (WMV 7, 8 and 9 and VC-1; also `wmv-simd`) and `wma` (WMA 1 and 2, Pro, Lossless,
  Voice). `getWasmUrl` maps VC-1 to `wmv`.
- The `WMV3`, `WVC1` and `WMVA` tags are now known in AVI and Matroska as well.

Not supported: DVR-MS recordings (their audio is in another kind of stream), the Voxware audio codecs and image or
command streams.

### Fixes found on the way

- **Audio times inside a packet**: a WMA packet holds several frames and FFmpeg gives a time to the first only. The wasm
  audio decoder now stamps the others from the samples before them; the audio clock froze between packets (up to 0.7 s
  with WMA Pro).
- **WMA bit rate**: stream analysis no longer replaces the bit rate of the header for WMA 1 and 2. The decoder derives its
  tables from it, and low rate files failed on every packet.
- **AVI seeking**: after a seek, the chunks between the read position and the target got the time and key flag of later
  ones, so decoding could start without a keyframe (broken picture until the next one). It happened with audio in large
  chunks (PCM, WMA). The index of audio with a sample size (PCM, WMA) was also compared in the wrong unit, which made a
  seek read from near the start of the file; and empty chunks no longer shift the times after a seek.
- **AVI detection**: a file whose RIFF size happened to be valid multi-byte UTF-8 was not recognized as AVI.
- **Matroska**: WMV3 and VC-1 in `V_MS/VFW/FOURCC` use the times as decoding times; WMA in `A_MS/ACM` is read.

### Tests

- Packets (bytes, times, keyframes) equal to `ffmpeg -c copy -f framemd5` for the sample files of the FFmpeg archive and
  files made with ffmpeg; files cut at the end differ only in the last, incomplete object. Seeks to random times with
  and without the index; 600 corrupted files without a hang (`build/stellaplay/asf-check`).
- Played and seeked in headless Chromium and Firefox, comparing the picture after each seek with the frame of that time:
  WMV 7, 8, 9 (with B and BI frames), VC-1 Advanced (WMVA, WVC1 1080p and interlaced), WMA 1, 2, Pro 5.1, Lossless and Voice, and
  the same streams in AVI and Matroska. Chromium also without cross-origin isolation and without SIMD.

## 1.4.0-sp.11 (2026-12-20)

### External audio: a seek before play() moves the other file too

- `seek()` made after `load()` and before `play()` (how a player starts at a saved position) skipped the external
  audio: no audio stream is selected before `play()`, and the external seek required one. The other file stayed at its
  time 0 and `play()` demuxed it from there, dropping every packet up to the video's time. With a remote source the
  whole file up to that point was downloaded first: about 380 MB and minutes over a slow link for a 425 MB MP4 opened
  at 40 min, with the picture frozen meanwhile. The external seek now runs whenever an external audio is loaded.
- The seek of the loaded file and the one of the external audio now run at the same time (each has its own IO).

## 1.4.0-sp.10 (2026-12-18)

### External audio: the video of one file with an audio track of another

- **New load option `externalAudio`** (`AVPlayer.load(source, { ext, http, externalAudio: { source, ext, http?,
  trackIndex, offset, rate } })`) and **`AVPlayer.setExternalAudioTiming(offset, rate)`**. The video (and subtitles)
  come from the loaded file and one audio track from another file (another release of the same movie or episode),
  read through its own IO and demux task (url or `CustomIOLoader`, like the main source). `trackIndex` counts the
  other file's audio tracks only; `tB = tA * rate + offset` in seconds (`rate` 1: same speed; 23.976 / 25 for a PAL
  speed-up). The timeline, duration, seek and `getStreams` stay those of the loaded file. Its own audio tracks are not
  listed nor decoded; the other file's audio tracks take their place in `getStreams` (unique ids) and
  `getSelectedAudioStreamId`/`selectAudio` work with them. Without `externalAudio` nothing changes. Not for live,
  HLS or DASH (ignored with a warning).
- **Times are mapped in the demuxer** (`DemuxPipeline`, `DemuxTaskOptions.timeMap`, `setTimeMap`): pts, dts and
  durations of the other file become `(t - offset) / rate` before anything else sees them; packets before 0 are
  dropped and a connected packet past the end of the loaded file ends the task. Seek takes and returns times of the
  loaded file and looks for `max(0, t * rate + offset)`. After a seek, packets of the connected streams ending more than
  300 ms before the target are skipped (the other file lands on its keyframe before it, seconds earlier with a long
  GOP: decoding and dropping that audio made it start up to half a second after the picture). A seek the other file
  cannot do (past its end) ends its task instead of leaving it where it was.
- **rate other than 1: the audio is not stretched.** It plays at its own speed, and the video renderer's clock runs at
  `playRate / rate` (about 4.3% faster for a PAL audio on a film), still following the audio clock. MSE is not used in
  that case (its video cannot change speed); with rate 1 MSE plays the external audio as well.
- **The other file ending first**: the video goes on without sound and the player ends with the video. Seeking back
  before its end restarts it. While it has nothing to play, `getAudioClock()` gives NaN (the worklet's leftover anchors
  pointed up to 24 s away).
- **`setExternalAudioTiming`** while playing or paused moves only the audio (the video goes on, status unchanged):
  the time map changes, the other file seeks to the video's time and the audio render is placed there (35-125 ms on the
  bench). Calls are applied one at a time, in order; one made during a seek or a track change waits for it. After the
  audio ended, under MSE or before play, a normal seek (or just the reader's position) is used instead.
- **Cleanup**: `stop`, `destroy` and a new `load` unregister the other file's demux and IO tasks, call `stop()` of its
  `CustomIOLoader`, and release its control port (`Controller.createDemuxerControlPort`/`destroyDemuxerControlPort`).
- Without threads (no cross-origin isolation), the worker's stats sync only sends the media types a task feeds
  (`IODemuxPipeline`), so the second task does not overwrite the main one's video queue.

Measured on the bench (ffmpeg-generated files: a 60 s 720p H.264 one, and other releases with 40 ms beeps at known
times; `getAudioClock()` against the rendered video time every 100 ms; beeps detected in the output and mapped to
media time), Chrome and Firefox headless, cross-origin isolated:

- 30 s of play: mean deviation 22-37 ms (standard deviation 13-23, drift under 40 ms/min), as the file alone with its
  own audio (28-38 ms); 34-45 ms in the 6 s after each live timing change.
- Every beep heard at its mapped time: MKV AC-3 track 2 of 2 with offset +3 s: -0.6 ms; AVI Xvid + MP3 with offset
  -2 s, ending at 45 s of a 60 s file: +16 ms (the MP3 encoder delay); PAL MP4 AAC and PAL MKV AC-3 (rate 23.976 / 25):
  under 0.5 ms mean, 11 ms max. Also with a `CustomIOLoader`, after a timing change while paused and after switching
  tracks of the other file.
- Seeks forward, backward, 8 s before the end and after the end: the clock starts 190-240 ms behind and is caught up
  in 1.2-1.4 s, as the file alone (170-280 ms, 1-1.9 s); with the AVI (10 s GOP) one seek in five started 470 ms
  behind (2.8 s). Without the post-seek skipping above, 300-500 ms and up to 3.5 s with the long-GOP files.
- Without cross-origin isolation the video time in the stats is only synced every 500 ms, so this measure is not
  usable there (the file alone gives the same 280 ms sawtooth, with sp.9 too); the beeps map as above.
- MSE (rate 1, AVI Xvid + MP3 forced onto MSE): plays, seeks, ends and replays; the sync was not measured (the sound
  goes through the media element).
- Unchanged without `externalAudio`: MKV H.264 + AC-3 and AVI Xvid + MP3 alone against sp.9.

**Limitations:** the other file's video is still read (and dropped); seeking an AVI or a Matroska without audio cues
lands on a video keyframe of that file, read through to the target; the loaded file's own audio tracks cannot be
selected while an external audio is set (load again without it); MSE is not used with a rate other than 1, and a
timing change under MSE does a full seek; Safari not tested.

## 1.4.0-sp.9 (2026-12-10)

### From upstream (zhaohappy/libmedia after v1.4.0, up to bb7fba4, cherry-picked)

- Seeking: the software decoder skips the non-reference frames before the seek target (8bb116f, mpv's
  hr-seek-framedrop); a seek no longer waits on an audio that already ended, and restarts it when going back before its
  end (e984799, 974de87); leftover decoder timestamps are dropped when draining before a backward seek (c69e81d).
- `WebVideoDecoder.isSupported` is awaited (63da932): before, the promise was always truthy, so every codec WebCodecs
  does not decode (MPEG-4 Part 2, MPEG-2, RealVideo...) first opened a WebCodecs software decoder, failed and recreated
  the wasm one. The decoder fallback now also switches the active decoder (78606d0).
- Matroska: a seek head entry is followed once (7a968f6, files from IDM's mkvlib looped for good); `CodecDelay` is read
  and the timestamps use doubles (from bb7fba4).
- Network: HTTP failures reach the demuxer as `NETWORK_ERROR` instead of `DATA_INVALID`, and aborting while the file
  length is fetched no longer throws (ffbe54b, 833e99d).
- MSE (only above 1080p without a hardware decoder, or Safari): fc9afdc, a0e7202, d22d274, 89a2077, 2c3e74e.
- HDR names, `detectHDR` null checks, docs, `cheap` update (shared memory falls back to 8192 pages when the maximum
  cannot be reserved).
- Not taken: 7ce3448 (lower-case `xvid`, already covered since sp.6 for every FourCC).

**Merged with this fork:**

- The skipping before the seek target and the automatic skipping of sp.3 go through one place
  (`updateAutoDiscard`): the level applied is the highest of the play rate one, the automatic one and the seek one, so
  none undoes another.
- Matroska lacing keeps sp.8's per-frame timestamps; from bb7fba4 only `CodecDelay`, the doubles and the block duration
  taken from `DefaultDuration` when `BlockDuration` is missing.

### Frame times in AVI when the decoder skips B-frames

- **`WasmVideoDecoder` keeps `dtsQueue` aligned when a B-VOP gives no frame** (MPEG-4 Part 2 without pts, i.e. AVI).
  Without pts every packet puts its dts in the queue and every output frame takes the smallest one. A skipped B-VOP
  (`AVDISCARD_NONREF`/`BIDIR`, or fewer than two reference frames since the flush, as after a seek into an open GOP)
  left its dts behind, and every later frame got the time of an earlier one. With 8bb116f, a seek 3 s before the end
  of a 1080p Xvid with B-frames showed no frame at all (all of them stamped before the target). A B-frame is shown
  right after it is decoded, so its slot is the dts of the packet before it: the newest entry is moved on instead of
  adding one. The VOP types come from the packet (start code `00 00 01 B6`); packed bitstream ("P+B" in one chunk)
  decodes the B-VOP with the next packet.
- For the other codecs without pts (H.264, HEVC, MPEG-2 in AVI) the non-reference skipping is not applied, since it
  cannot be told which frames come out.
- **FFmpeg pinned to libmedia7.0 9240e2b** (sign of the H.264 SIMD 8x8 IDCT, which showed artifacts in High profile
  decoded by `h264-simd.wasm`).

Measured on the bench (Chrome and Firefox headless, cross-origin isolated): backward seeks in AVI Xvid with B-frames
froze the picture with sp.8 (sound going on, video up to 73 s behind; a real episode too) and now land; a seek after
the end now moves the picture (it stayed at the end); a seek 3 s before the end shows frames again; RMVB decodes about
40% fewer frames for the same seeks; laced Matroska audio clock unchanged (3 ms deviation, no steps back).

## 1.4.0-sp.8 (2026-12-10)

### Audio clock with laced Matroska audio

- **Every frame of a laced Matroska block gets its own timestamp** (`IMatroskaFormat.parseBlock`). mkvmerge puts
  several audio frames in one block (8 AC-3 frames = 256 ms is common) with one timestamp. libmedia gave all of them
  the block's pts and the whole block's duration, so the audio render's pts stood still for 256 ms and then jumped:
  `getAudioClock()` became a sawtooth (72 ms standard deviation, 150 steps backwards in 10 s) and the video, which
  follows that clock since sp.4, sped up and slowed down all the time ("little jumps", audio out of sync). Like FFmpeg's
  `matroskadec`, frame i now gets pts + i * (BlockDuration / frames), or + i * the track's `DefaultDuration`, which is
  now parsed (`TRACK_DEFAULT_DURATION`); each packet's duration is that of one frame.
- **The audio render places a frame that repeats the previous frame's pts right after it** (`clockPts` in
  `AudioRenderPipeline`, normal and fake play), counting the samples. This covers laced blocks with no duration in the
  file and any other source that stamps only the first of several frames. Frames with a new pts are taken as they come,
  and a seek starts counting again.
- Measured (`getAudioClock()` sampled each animation frame for 10 s, Firefox and Chrome, cross-origin isolated, 1280x720
  H.264 + AC-3 or AAC re-laced 8 frames per block): standard deviation 71-72 ms (AC-3) and 48-49 ms (AAC) with 127-148
  steps backwards before; 3-4 ms and none after, with or without `DefaultDuration`, from the start and after a seek. Files
  without lacing are unchanged (3 ms).

## 1.4.0-sp.7 (2026-12-10)

### RealMedia (.rm, .rmvb)

- **New demuxer `IRmFormat`** (`AVFormat.RM`, detected by the `.RMF` header, extensions `rm`/`rmvb`). The parsing is in
  `formats/rm/RmDemuxer.ts`, a port of FFmpeg's `rmdec.c` in plain TypeScript (no cheap structures, so it runs in Node):
  - RealVideo frames split into slices across packets are reassembled into the layout of FFmpeg's rv decoders (slice
    count, then offset table, then data); several frames in one packet are split.
  - RV30/RV40 B-frames get their presentation time from the 13-bit picture timestamp, relative to the last I/P frame
    (`rv34_parser.c`); dts is derived so it only moves forward.
  - Interleaved RealAudio (`genr` for Cook/ATRAC3, `Int4` for 28.8, `sipr` with its nibble reordering) is
    de-interleaved per super block; `vbrs`/`vbrf` (AAC) are split into their frames. Every frame gets a timestamp
    (the container stamps only the super block), counted in samples (audio time base 1/sample rate). AC-3 (`dnet`) is
    byte-swapped.
  - Seeking uses the INDX chunks when the file has them. Without them (many files are cut short and lose the index at
    the end) an interpolation search over the file finds the keyframe at or before the target (about 3 reads of the
    1 MiB IOReader buffer per seek on a 1h41 file); keyframes seen while playing or searching are remembered. The
    reader starts at the audio super block that covers the keyframe, so the sound starts with the picture.
  - After a seek, RV30/RV40 B-frames are dropped until two I/P frames have been read: the B-frames right after the
    keyframe reference a frame before it, and the rv decoders reject them ("B-frame without reference data").
  - On a 1h41 RMVB (RV40 656x352 + Cook 44.1 kHz stereo), all 393740 packets have the same bytes as ffmpeg's
    `framemd5` and the video timestamps are identical (`build/stellaplay/rm-check`).
- **CI builds the `rv` (RealVideo 1-4, also `rv-simd`) and `ra` (Cook, SIPR, RALF) decoders**: the build scripts and
  `getWasmUrl` already knew them, the release did not ship them.
- RealMedia never goes to MSE (no browser plays RealVideo/RealAudio).

### Video decoding

- **`VideoDecodePipeline` skips a packet the wasm decoder rejects as invalid data** (`AVERROR_INVALIDDATA`) instead of
  ending the video, up to 64 in a row (the count restarts on every decoded frame and on seek). Before, one damaged or
  unreferenced packet anywhere (common in old AVI and RMVB files) froze the picture for the rest of the playback while
  the sound went on. Other errors still end the video as before; WebCodecs decoders are unchanged.

## 1.4.0-sp.6 (2026-12-08)

- **Lower-case FourCC ("xvid", "divx", "dx50"...) is recognized** in AVI and in MKV (`V_MS/VFW/FOURCC`):
  `riff.getBmpCodecId` tries the exact tag and then one that ignores case, like FFmpeg's `ff_codec_get_id`. Before,
  an AVI tagged "xvid" had no video codec: the audio played and no frame ever came out (a whole series of Regular
  Show episodes, Xvid 720x480 + AC-3).

## 1.4.0-sp.5 (2026-12-07)

### AVI with MP3/MP2 audio cut across chunks

- **MPEG audio is re-framed in the AVI demuxer** (`formats/avi/MpegAudioFramer.ts`, used by `IAviFormat.readAVPacket`).
  Many AVI muxers cut the MP3 into chunks that do not start on a frame (in a real Xvid episode only 2 of 1377 chunks
  started with a frame header). FFmpeg parses those streams (need_parsing); libmedia passed the chunks as packets, the
  decoder rejected 4778 of 5169 and the audio stayed silent with its clock stopped. The framer finds the frames (a
  start is trusted only when the next header follows), gives each its exact dts (the byte position on CBR streams with
  dwSampleSize 1, the sample count elsewhere) and resets on seek. On that file it yields the same 51614 frames and
  timestamps as ffprobe. Only streams whose dts counts bytes (CBR) go through it: VBR MPEG audio in AVI has one frame
  per chunk and keeps the original path.

### Audio clock

- `getAudioClock()` returns NaN when nothing new has reached the speakers for over a second (audio that does not
  decode, a long stall) and ignores buffers without a timestamp (NOPTS arrived as -2^59). Before, the clock stayed
  frozen (or garbage) and, since 1.4.0-sp.4, the video followed it: it ran at 2x towards a wrong time.

## 1.4.0-sp.4 (2026-12-05)

### Audio/video sync

- **The video follows the precise audio clock** (`Controller.setPreciseAudioClock`, `VideoRenderPipeline` `syncPts`).
  The renderer keeps its own master clock, which the audio pipeline corrected once a second with an estimate (pts
  minus a guessed latency, without the output latency) and only when it was more than 100 ms off. Measured with
  white-frame/click markers: in Firefox at 1920×804 the picture was 110–150 ms behind the sound (the clock drifted up
  to the dead zone); in Chrome ~25 ms. Now, while audio plays with video, the player sends `getAudioClock()` (media
  time at the speakers, from the AudioWorklet anchors and `getOutputTimestamp`) every 200 ms and the renderer corrects
  past 20 ms by slewing its clock at most 10 ms per 100 ms (±10% speed: frames come a few ms early or late, none is
  skipped or repeated by the correction); errors over 100 ms (after a stall) keep the faster steps. The pipeline's
  estimate is only used when that clock is unavailable. It also accounts for large output
  latencies (Bluetooth), which the estimate ignored.

## 1.4.0-sp.3 (2026-12-05)

Measured with a 1080p Xvid (B-frames, 23.976 fps) in headless Chrome (real GPU) and Firefox:
- With threads (`crossOriginIsolated` page), the decoder work is split over two threads (23% + 23% of an efficiency
  core instead of 49% on one), so a core twice as slow still keeps up. In Firefox, where decoding and rendering share
  one worker without threads, playback went from ~12 fps (video falling further behind) to 24 fps.
- Under CPU contention the automatic skip turned on and kept the delay bounded.
- The SIMD builds of mpeg4/mpeg2 cost the same CPU as the plain ones (±1%); they matter for native atomics.

### Decoding

- **Automatic skipping of non-reference frames when decoding falls behind** (`VideoDecodePipeline`), like mpv's
  `--framedrop=decoder`. The renderer writes how late its last frame was (`stats.videoRenderLate`); when that stays
  above two frame intervals (at least 80 ms) for 300 ms, the decoder sets `skip_frame` to `AVDISCARD_NONREF` (B-frames
  in MPEG-4 ASP/MPEG-2, `nal_ref_idc == 0` in H.264) and goes back to decoding every frame once it has been caught up
  for 3 s (doubling, up to 30 s, if it is needed again soon). It never goes past NONREF, so reference frames are never
  skipped and there are no artifacts. The playback-rate levels still apply (the higher of the two wins), it resets on
  seek, and `stats.videoDecodeDiscard` / `videoAutoDiscardCount` report it.
- **The old escalation is gone.** `StatsController` stepped `skip_frame` up every 5 s while the video was more than 1 s
  behind (also when it was only waiting for the network), up to `AVDISCARD_NONKEY` — keyframes only, the picture frozen
  for a whole GOP — and never stepped back, not even after a seek. `AVPlayer.onVideoDiscard` is now a no-op.
- `decoder_discard` returns a value (it is declared `int`).
- **More decoder threads** (`openSoftwareDecoder`). 720p–1080p MPEG-4/MPEG-2/H.264 at ≤30 fps got a single thread, and
  the `framerate > 60` branch was unreachable. Now: 3 threads (4 for HEVC/VVC/AV1) from 720p, 4/6 above 60 fps, 2 from
  360p, always leaving two cores for rendering, audio and the main thread. Threads only start when the page is
  `crossOriginIsolated`.
- **`getAudioClock()` works with threads** (`AudioSourceWorkletProcessor2`, `AudioRenderPipeline` `pull`). The
  threads worklet reads the PCM from shared memory and never reported which media time it was playing, so on a
  `crossOriginIsolated` page the fine audio clock was always NaN. `pull` now takes `withPts` and answers
  `{ ret, pts }`, and the processor reports the clock at the start of each buffer like the other one.
- **SIMD builds of `mpeg4`, `msmpeg4` and `mpeg2video`** (`mpeg4-simd.wasm`…): FFmpeg has no hand-written wasm SIMD for
  them, but the SIMD build gets auto-vectorization, bulk memory, sign-ext and native atomics.

## 1.4.0-sp.2 (2026-12-05)

### Video

- **The video no longer falls behind the audio when rendering is slow** (`VideoRenderPipeline`). In a worker
  libmedia rendered every frame however late (on the main thread it drew every other frame past 100 ms): with a
  render slower than the frame rate the video fell further behind each second (measured: 23 fps for a 24 fps film in
  fullscreen on a 3440×1440 screen, 0.5 s → 3.9 s behind in a minute) and only caught up after leaving fullscreen.
  It now draws only the newest frame that is due, as ffplay and mpv do: a frame whose successor is already due is
  dropped (`videoFrameDropCount`). When the successor is not decoded yet but is due by the frame interval, the
  renderer waits for it, up to one frame interval, instead of drawing a stale frame; if decoding itself falls
  behind, it draws the frame at hand.
- **The canvas is no larger than the video** (`ImageRender.setDevicePixelRatio`). The canvas was
  `container × devicePixelRatio`, several times the video's pixels in fullscreen on a large or HiDPI screen, so every
  frame cost more and looked the same (the browser scales it up). The render now uses
  `min(devicePixelRatio, video / viewport)` as its pixel ratio (taking SAR and 90° rotation into account), kept up to
  date on resize and when the video size changes: a 1920×804 film on 3440×1440 draws 1.5 MP per frame instead of 5.

## 1.4.0-sp.1 (2026-12-03)

### Audio

- **AudioWorklet without `blob:`** (`AVPlayer.audioWorkletUrl`, `audioWorkletThreadsUrl`). The build ships the
  processors as files (`audio-worklet.js`, `audio-worklet-threads.js`); with the URL set, they are registered
  from it and pages whose CSP blocks `blob:` in `script-src` keep the AudioWorklet.
- **The AudioWorklet registration never hangs** (`AVPlayer.registerAudioWorklet`, `audioWorkletTimeout`,
  `audioWorkletReady`). A failure, or no answer within 5 s (some headless browsers never settle `addModule`),
  falls back to `AudioBufferSourceNode` instead of blocking `load()`. `enableAudioWorklet: false` no longer
  registers the processor at all.
- **Playback rate changes without gaps.** The stretchpitcher (SoundTouch) is no longer flushed when the rate goes
  back to 1x: `flush()` pads its tail with silence and `clearInput()` makes TDStretch skip input the next time it
  starts, which made an audible gap (up to ~180 ms) on every change. Once used, it stays in the chain at 1x until
  the next seek or restart, as SoundTouch recommends, and it is created before the switch instead of in the pull
  path. Measured with 10 changes between 0.97x, 1x and 1.03x: 3 gaps (340 ms) and 13 clicks before, 0 gaps and
  1 click (the first switch) after.
- **`AudioBufferSourceNode` fallback keeps ~200 ms scheduled ahead.** It used to schedule the next 53 ms buffer
  only from the `onended` of the previous one; with the main thread late every time, the start time fell behind
  the context clock and playback ran at ~0.85x in Firefox after a pause. Pause now stops the scheduled buffers
  and resumes them from the same sample, and the node tells the renderer how much it has queued so the audio
  clock given to the video stays right.
- Fixed `restart` in `AudioSourceWorkletProcessor` (`===` instead of `=`).

### Formats

- **AC-3 at 44.1 kHz in MPEG-PS and MPEG-TS** (`Ac32RawFilter`). The frame duration in microseconds
  (1536 / 44100 × 10⁶) is not an integer and went to `BigInt()` without truncation, so `load()` failed with
  "analyze stream failed, ret: -2" (`RangeError ... can't be converted to BigInt`). This is what broke `.mpg`/`.vob`
  files with AC-3 audio; MPEG-PS itself demuxes fine.

- **DVD subtitles in MPEG-PS arrive on time** (`IMpegpsFormat`). The demuxer closed a packet only when the next
  PES of the same stream started; for a subtitle stream that is the next subtitle, so every subtitle reached the
  player seconds late (when the next one was read) and the last one never did. A DVD SPU starts with its size,
  so it now goes out as soon as it is whole.

- **More audio decoders**: MP1/MP2, TrueHD/MLP, ALAC and AMR-NB/WB are built (`mp2.wasm`, `truehd.wasm`,
  `alac.wasm`, `amr.wasm`) and accepted by the player (`AVPlayerSupportedCodecs`). MP4/3GP map `alac`, `samr`,
  `sawb` and `mlpa`; the ALAC box goes to the decoder as its extradata.
- **TrueHD in real time.** TrueHD and MLP come in 40-sample access units (~1100 packets/s), and three places
  assumed packets of ~20 ms: the demuxer queue was 20 packets (18 ms of TrueHD) and it read one packet per loop
  tick, the decoder asked the demuxer for one packet per message, and the renderer got one 40-sample frame per
  message. The audio queue now holds as much time as 20 AAC packets, a demux tick reads on for up to 4 ms while
  a queue is short, the decoder pulls TrueHD/MLP packets 64 at a time (`pullBatch`), and frames under 256
  samples are merged up to 1024 before the renderer. TrueHD went from 0.84x with 135 clicks in 15 s to 1.00x
  with none.

### Subtitles

- **Bitmap subtitles: PGS and VobSub** (`PgsDecoder`, `VobSubDecoder`, `AVSubtitleType.SUBTITLE_BITMAP`).
  `S_HDMV/PGS` (Blu-ray, MKV and .sup) and `S_VOBSUB` / DVD subtitles (MKV with the .idx header, VOB/MPEG-PS)
  are decoded in JS into RGBA rects and drawn on a canvas in the subtitle box, scaled with the video. PGS uses
  the palette from the stream (BT.709 above 576 lines, BT.601 below); VobSub uses the .idx palette, or grey
  levels as FFmpeg guesses them when there is none (VOB). A subtitle without an end time (PGS always, VobSub
  without a stop command) ends when the next one starts. The forced flag is kept in `AVSubtitleRect.flags`.
- **The subtitle at the seek point is no longer dropped** (`AVPlayer.doSeek`). The render almost always has a
  pull waiting; the first subtitle after the seek answered it and was then wiped by `reset()`, which ran after
  the demuxer seek. It now runs before. A subtitle that started before the seek point is still lost (packets
  before the keyframe are not read), as before, for text subtitles too.

### Clock and buffer

- **`player.getAudioClock()`**: media time (ms) of the audio at the speakers, from the AudioContext clock
  (`getOutputTimestamp`). Each output buffer carries its start PTS (`withPts` in `pullBuffer`) and the worklet
  reports when it starts playing it. Without threads, `currentTime` only moves when the stats reach the main
  thread, every 500 ms; the new clock is within ~3 ms of a straight line (6 ms worst case).
- **`player.getBufferedTime()`**: end (ms) of what is demuxed and waiting, from the packet queues.
