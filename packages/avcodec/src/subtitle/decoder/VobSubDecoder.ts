/*
 * libmedia VobSub (DVD SPU) subtitle decoder
 *
 * Copyright (C) 2026 lunosat, for StellaPlay (https://github.com/lunosat/libmedia)
 *
 * This file is part of libmedia.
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

import {
  type AVPacket,
  type AVSubtitle,
  type AVSubtitleRect,
  type AVCodecParameters,
  getAVPacketData,
  AVSubtitleType,
  AV_SUBTITLE_FLAG_FORCED
} from '@libmedia/avutil'

import { mapUint8Array } from '@libmedia/cheap'
import { text } from '@libmedia/common'

import Decoder from './Decoder'

interface Output {
  pts: int64
  duration: int64
  endsAtNext: boolean
  rects: AVSubtitleRect[]
}

/**
 * The .idx header (Matroska CodecPrivate of S_VOBSUB): frame size and the 16-color RGB palette.
 */
export function parseVobSubHeader(header: string) {
  let width = 0
  let height = 0
  let palette: number[] | null = null
  const size = /^\s*size\s*:\s*(\d+)\s*x\s*(\d+)/im.exec(header)
  if (size) {
    width = +size[1]
    height = +size[2]
  }
  const colors = /^\s*palette\s*:\s*(.+)$/im.exec(header)
  if (colors) {
    const list = colors[1].split(',').map((c) => parseInt(c.trim(), 16)).filter((c) => c === c)
    if (list.length) {
      palette = list
    }
  }
  return { width, height, palette }
}

/**
 * 2-bit run-length decoding of one field (every other line) of the SPU bitmap.
 */
export function decodeSpuField(
  data: Uint8Array,
  start: number,
  end: number,
  out: Uint8Array,
  width: number,
  height: number,
  firstLine: number
) {
  // position in nibbles
  let nibble = start * 2
  const limit = end * 2
  const next = () => {
    if (nibble >= limit) {
      return 0
    }
    const byte = data[nibble >> 1]
    const v = (nibble & 1) ? (byte & 0x0f) : (byte >> 4)
    nibble++
    return v
  }
  for (let y = firstLine; y < height; y += 2) {
    let x = 0
    while (x < width) {
      if (nibble >= limit) {
        return
      }
      let v = next()
      if (v < 0x4) {
        v = (v << 4) | next()
        if (v < 0x10) {
          v = (v << 4) | next()
          if (v < 0x40) {
            v = (v << 4) | next()
          }
        }
      }
      const color = v & 3
      let length = v >> 2
      if (!length || x + length > width) {
        // zero length: to the end of the line
        length = width - x
      }
      if (color) {
        out.fill(color, y * width + x, y * width + x + length)
      }
      x += length
    }
    // every line starts on a byte boundary
    nibble = (nibble + 1) & ~1
  }
}

/**
 * DVD subtitles (S_VOBSUB in Matroska, private stream 1 0x20–0x3f in MPEG-PS). Each SPU carries a 4-color
 * bitmap, its position, which of the 16 palette entries each color uses, its transparency and the display
 * start and stop delays. Without a palette (MPEG-PS has no .idx), the opaque colors become grey levels as
 * FFmpeg guesses them.
 */
export default class VobSubDecoder extends Decoder {

  private width: number
  private height: number
  private palette: number[] | null
  private pending: Uint8Array | null
  private pendingPts: int64
  private queue: Output[]

  constructor(parameters?: pointer<AVCodecParameters>) {
    super()
    this.width = 0
    this.height = 0
    this.palette = null
    this.pending = null
    this.queue = []
    if (parameters && parameters.extradata && parameters.extradataSize) {
      const header = parseVobSubHeader(text.decode(mapUint8Array(parameters.extradata, reinterpret_cast<size>(parameters.extradataSize))))
      this.width = header.width
      this.height = header.height
      this.palette = header.palette
    }
  }

  public sendAVPacket(avpacket: pointer<AVPacket>): int32 {
    let data = getAVPacketData(avpacket)
    // one SPU may come in several packets (MPEG-PS): the first 2 bytes give its whole size
    if (this.pending) {
      const joined = new Uint8Array(this.pending.length + data.length)
      joined.set(this.pending)
      joined.set(data, this.pending.length)
      data = joined
    }
    else {
      this.pendingPts = avpacket.pts
    }
    if (data.length < 4) {
      this.pending = data.slice()
      return 0
    }
    const size = (data[0] << 8) | data[1]
    if (size > data.length) {
      this.pending = data.slice()
      return 0
    }
    this.pending = null
    const msToTimeBase = avpacket.timeBase.num ? avpacket.timeBase.den / (avpacket.timeBase.num * 1000) : 1
    this.parse(data.subarray(0, size), this.pendingPts, msToTimeBase)
    return 0
  }

  private colorOf(index: number, alpha: number, guessed: number[] | null): [number, number, number, number] {
    const rgb = guessed ? guessed[index] : this.palette![index] ?? 0
    return [(rgb >> 16) & 0xff, (rgb >> 8) & 0xff, rgb & 0xff, alpha]
  }

  private parse(data: Uint8Array, pts: int64, msToTimeBase: number) {
    const size = data.length
    let control = (data[2] << 8) | data[3]

    let start = -1
    let stop = -1
    let forced = false
    const colormap = [0, 0, 0, 0]
    const alpha = [0, 0, 0, 0]
    let x1 = 0
    let x2 = -1
    let y1 = 0
    let y2 = -1
    let top = 0
    let bottom = 0

    let guard = 0
    while (control + 4 <= size && guard++ < 64) {
      // delay in units of 1024 / 90000 s
      const date = ((data[control] << 8) | data[control + 1]) * 1024 / 90
      const nextControl = (data[control + 2] << 8) | data[control + 3]
      let p = control + 4
      let done = false
      while (p < size && !done) {
        const command = data[p++]
        switch (command) {
          case 0x00:
            forced = true
            start = date
            break
          case 0x01:
            start = date
            break
          case 0x02:
            stop = date
            break
          case 0x03:
            colormap[3] = data[p] >> 4
            colormap[2] = data[p] & 0x0f
            colormap[1] = data[p + 1] >> 4
            colormap[0] = data[p + 1] & 0x0f
            p += 2
            break
          case 0x04:
            alpha[3] = data[p] >> 4
            alpha[2] = data[p] & 0x0f
            alpha[1] = data[p + 1] >> 4
            alpha[0] = data[p + 1] & 0x0f
            p += 2
            break
          case 0x05:
            x1 = (data[p] << 4) | (data[p + 1] >> 4)
            x2 = ((data[p + 1] & 0x0f) << 8) | data[p + 2]
            y1 = (data[p + 3] << 4) | (data[p + 4] >> 4)
            y2 = ((data[p + 4] & 0x0f) << 8) | data[p + 5]
            p += 6
            break
          case 0x06:
            top = (data[p] << 8) | data[p + 1]
            bottom = (data[p + 2] << 8) | data[p + 3]
            p += 4
            break
          case 0xff:
          default:
            // 0xff ends the sequence; an unknown command leaves the rest unreadable
            done = true
            break
        }
      }
      if (nextControl === control) {
        break
      }
      control = nextControl
    }

    const width = x2 - x1 + 1
    const height = y2 - y1 + 1
    const rects: AVSubtitleRect[] = []
    if (start >= 0 && width > 0 && height > 0 && top && bottom) {
      const indices = new Uint8Array(width * height)
      decodeSpuField(data, top, bottom > top ? bottom : size, indices, width, height, 0)
      decodeSpuField(data, bottom, bottom > top ? size : top, indices, width, height, 1)

      let guessed: number[] | null = null
      if (!this.palette) {
        // as FFmpeg's guess_palette: opaque colors from white down to black, in color order
        guessed = []
        const levels = new Map<number, number>()
        const opaque = new Set<number>()
        for (let i = 0; i < 4; i++) {
          if (alpha[i]) {
            opaque.add(colormap[i])
          }
        }
        let level = 0xff
        const step = opaque.size > 1 ? Math.floor(0xff / (opaque.size - 1)) : 0
        for (let i = 0; i < 4; i++) {
          const c = colormap[i]
          if (alpha[i] && !levels.has(c)) {
            levels.set(c, Math.max(0, level))
            level -= step
          }
        }
        for (let i = 0; i < 16; i++) {
          const l = levels.get(i) ?? 0
          guessed.push((l << 16) | (l << 8) | l)
        }
      }
      const colors = [0, 1, 2, 3].map((i) => this.colorOf(colormap[i], alpha[i] * 17, guessed))

      const rgba = new Uint8ClampedArray(width * height * 4)
      for (let i = 0, j = 0; i < indices.length; i++, j += 4) {
        const c = colors[indices[i]]
        rgba[j] = c[0]
        rgba[j + 1] = c[1]
        rgba[j + 2] = c[2]
        rgba[j + 3] = c[3]
      }
      rects.push({
        type: AVSubtitleType.SUBTITLE_BITMAP,
        flags: forced ? AV_SUBTITLE_FLAG_FORCED : 0,
        text: '',
        bitmap: { x: x1, y: y1, width, height, data: rgba }
      })
    }

    const begin = start >= 0 ? start : 0
    this.queue.push({
      pts: pts + BigInt(Math.round(begin * msToTimeBase)),
      duration: stop > begin ? BigInt(Math.round((stop - begin) * msToTimeBase)) : 0n,
      endsAtNext: !(stop > begin),
      rects
    })
  }

  public receiveAVFrame(sub: AVSubtitle): int32 {
    if (!this.queue.length) {
      return 0
    }
    const item = this.queue.shift()!
    sub.pts = item.pts
    sub.duration = item.duration
    sub.endsAtNext = item.endsAtNext
    if (this.width && this.height) {
      sub.width = this.width
      sub.height = this.height
    }
    for (let i = 0; i < item.rects.length; i++) {
      sub.rects.push(item.rects[i])
    }
    return 1
  }

  public flush(): int32 {
    this.pending = null
    return 0
  }
}
