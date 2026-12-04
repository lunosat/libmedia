# lunosat/libmedia — changes for StellaPlay

Fork of [zhaohappy/libmedia](https://github.com/zhaohappy/libmedia) (LGPL-3.0-or-later), based on the `v1.4.0` tag.
Versions are tagged `1.4.0-sp.N`. Every modified file carries a "Modified for StellaPlay" notice in its header.
The WebAssembly decoders are FFmpeg builds configured with `--enable-gpl --enable-version3`, so they are
GPL-3.0-or-later; their source (FFmpeg from [zhaohappy/FFmpeg](https://github.com/zhaohappy/FFmpeg), branch
`libmedia7.0`, plus the patches and scripts in this repository) is attached to every release.

## 1.4.0-sp.1 (unreleased)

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

### Clock and buffer

- **`player.getAudioClock()`**: media time (ms) of the audio at the speakers, from the AudioContext clock
  (`getOutputTimestamp`). Each output buffer carries its start PTS (`withPts` in `pullBuffer`) and the worklet
  reports when it starts playing it. Without threads, `currentTime` only moves when the stats reach the main
  thread, every 500 ms; the new clock is within ~3 ms of a straight line (6 ms worst case).
- **`player.getBufferedTime()`**: end (ms) of what is demuxed and waiting, from the packet queues.
