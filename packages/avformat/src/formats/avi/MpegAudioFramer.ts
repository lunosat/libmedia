/*
 * libmedia MpegAudioFramer
 *
 * Copyright (C) 2026 lunosat (https://github.com/lunosat/libmedia)
 *
 * This file is part of libmedia (fork for StellaPlay, see CHANGES-stellaplay.md).
 *
 * libmedia is free software; you can redistribute it and/or
 * modify it under the terms of the GNU Lesser General Public
 * License as published by the Free Software Foundation; either
 * version 3.1 of the License, or (at your option) any later version.
 *
 * libmedia is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * Lesser General Public License for more details.
 *
 */

/**
 * Splits an MPEG audio (MP1/MP2/MP3) byte stream into whole frames.
 *
 * AVI muxers often cut the audio into chunks that do not start on a frame boundary (a frame straddles two
 * chunks). FFmpeg runs the mpegaudio parser on those streams (need_parsing); without it the decoder receives
 * partial frames and rejects almost all of them ("Invalid data found when processing input"), so the audio stays
 * silent and its clock stops.
 *
 * Timestamps:
 * - byte clock (AVI stream with dwSampleSize 1, the usual CBR case): the packet dts counts bytes of the stream, so a
 *   frame's dts is exactly the dts of the byte where it starts;
 * - otherwise: dts of the chunk where the stream was (re)synced, plus the samples of the frames since then.
 *
 * Pure TypeScript (no wasm memory), so it can be unit tested in node.
 */

const SAMPLE_RATES = [
  [11025, 12000, 8000], // MPEG 2.5
  null,
  [22050, 24000, 16000], // MPEG 2
  [44100, 48000, 32000] // MPEG 1
]

// kbit/s by [mpeg1 ? 0 : 1][layer 1..3 - 1][index]
const BITRATES = [
  [
    [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
  ],
  [
    [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
  ]
]

export interface MpegAudioHeader {
  /** 0 = MPEG 2.5, 2 = MPEG 2, 3 = MPEG 1 */
  version: number
  /** 1, 2 or 3 */
  layer: number
  sampleRate: number
  /** bytes, header included */
  length: number
  samples: number
}

/** Parses the 4-byte header at `i`. null when it is not a valid (non free-format) frame header. */
export function parseMpegAudioHeader(buf: Uint8Array, i: number): MpegAudioHeader | null {
  if (i + 4 > buf.length || buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) {
    return null
  }
  const version = (buf[i + 1] >> 3) & 3
  const layerBits = (buf[i + 1] >> 1) & 3
  const bitrateIndex = buf[i + 2] >> 4
  const rateIndex = (buf[i + 2] >> 2) & 3
  const padding = (buf[i + 2] >> 1) & 1
  const rates = SAMPLE_RATES[version]
  if (!rates || layerBits === 0 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) {
    return null
  }
  const layer = 4 - layerBits
  const sampleRate = rates[rateIndex]
  const bitrate = BITRATES[version === 3 ? 0 : 1][layer - 1][bitrateIndex] * 1000
  let length: number
  let samples: number
  if (layer === 1) {
    length = (Math.floor(12 * bitrate / sampleRate) + padding) * 4
    samples = 384
  }
  else if (layer === 2 || version === 3) {
    length = Math.floor(144 * bitrate / sampleRate) + padding
    samples = 1152
  }
  else {
    // layer 3, MPEG 2 / 2.5
    length = Math.floor(72 * bitrate / sampleRate) + padding
    samples = 576
  }
  return { version, layer, sampleRate, length, samples }
}

export interface MpegAudioFrame {
  data: Uint8Array
  dts: bigint
  duration: bigint
  pos: bigint
}

/** Bytes kept while looking for a frame start before giving up on them (a few frames of the largest kind). */
const MAX_UNSYNCED = 16 * 1024

export default class MpegAudioFramer {

  private buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0)
  /**
   * The chunks the buffered bytes came from: offset of the chunk's first byte in buf (negative once its start was
   * consumed), its dts and its position in the file
   */
  private chunks: { start: number, dts: bigint, pos: bigint }[] = []
  private synced = false
  private last: MpegAudioHeader | null = null

  /** sample clock: dts of the last frame that started a chunk, and samples emitted since */
  private anchorDts = 0n
  private anchorSamples = 0
  private anchored = false

  constructor(
    private readonly timeBase: { num: number, den: number },
    private readonly byteClock: boolean
  ) {}

  public reset() {
    this.buf = new Uint8Array(0)
    this.chunks = []
    this.synced = false
    this.last = null
    this.anchored = false
  }

  private samplesToTimeBase(samples: number, sampleRate: number) {
    return BigInt(Math.round(samples * this.timeBase.den / (sampleRate * this.timeBase.num)))
  }

  /** Same stream as the frame before (a false sync inside the data rarely matches all of these). */
  private compatible(a: MpegAudioHeader, b: MpegAudioHeader) {
    return a.version === b.version && a.layer === b.layer && a.sampleRate === b.sampleRate
  }

  /** The chunk that holds byte `i` of the buffer. */
  private chunkAt(i: number) {
    let chunk = this.chunks[0]
    for (const c of this.chunks) {
      if (c.start > i) {
        break
      }
      chunk = c
    }
    return chunk
  }

  /** Adds a chunk (its bytes, dts in the stream time base and file position) and returns the whole frames ready. */
  public push(data: Uint8Array, dts: bigint, pos: bigint): MpegAudioFrame[] {
    const tail = this.chunks[this.chunks.length - 1]
    if (this.buf.length && this.byteClock && dts !== tail.dts + BigInt(this.buf.length - tail.start)) {
      // not the continuation of what is buffered (seek, missing chunk): start over from this chunk
      this.reset()
    }
    this.chunks.push({ start: this.buf.length, dts, pos })
    if (!this.buf.length) {
      this.buf = data
    }
    else {
      const joined = new Uint8Array(this.buf.length + data.length)
      joined.set(this.buf, 0)
      joined.set(data, this.buf.length)
      this.buf = joined
    }

    const frames: MpegAudioFrame[] = []
    const buf = this.buf
    let i = 0
    while (i + 4 <= buf.length) {
      const h = parseMpegAudioHeader(buf, i)
      if (!h || (this.synced && this.last && !this.compatible(this.last, h))) {
        this.synced = false
        i++
        continue
      }
      if (!this.synced) {
        // a frame start is only trusted when the next header follows it
        if (i + h.length + 4 > buf.length) {
          break
        }
        const next = parseMpegAudioHeader(buf, i + h.length)
        if (!next || !this.compatible(h, next)) {
          i++
          continue
        }
        this.synced = true
      }
      if (i + h.length > buf.length) {
        break
      }
      const chunk = this.chunkAt(i)
      let frameDts: bigint
      let duration: bigint
      if (this.byteClock) {
        frameDts = chunk.dts + BigInt(i - chunk.start)
        duration = BigInt(h.length)
      }
      else {
        // a frame that starts a chunk carries the chunk's dts; the frames after it count samples from there
        if (i === chunk.start || !this.anchored) {
          this.anchorDts = chunk.dts
          this.anchorSamples = 0
          this.anchored = true
        }
        frameDts = this.anchorDts + this.samplesToTimeBase(this.anchorSamples, h.sampleRate)
        this.anchorSamples += h.samples
        duration = this.anchorDts + this.samplesToTimeBase(this.anchorSamples, h.sampleRate) - frameDts
      }
      frames.push({ data: buf.slice(i, i + h.length), dts: frameDts, duration, pos: chunk.pos })
      this.last = h
      i += h.length
    }

    if (!this.synced && buf.length - i > MAX_UNSYNCED) {
      i = buf.length - 3
    }
    if (i > 0) {
      this.buf = buf.slice(i)
      const keep = this.buf.length ? this.chunks.indexOf(this.chunkAt(i)) : this.chunks.length
      this.chunks = this.chunks.slice(Math.max(0, keep)).map((c) => ({ ...c, start: c.start - i }))
    }
    return frames
  }
}
