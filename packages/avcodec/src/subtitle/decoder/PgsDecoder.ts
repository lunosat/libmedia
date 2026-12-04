/*
 * libmedia PGS (HDMV presentation graphics, Blu-ray) subtitle decoder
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
  type AVRational,
  type AVSubtitleRect,
  getAVPacketData,
  AVSubtitleType,
  AV_SUBTITLE_FLAG_FORCED
} from '@libmedia/avutil'

import Decoder from './Decoder'

const enum SegmentType {
  PALETTE = 0x14,
  OBJECT = 0x15,
  PRESENTATION = 0x16,
  WINDOW = 0x17,
  END = 0x80
}

interface PgsObject {
  width: number
  height: number
  rle: Uint8Array
  filled: number
}

interface CompositionObject {
  id: number
  x: number
  y: number
  forced: boolean
  crop: { x: number, y: number, width: number, height: number } | null
}

interface Presentation {
  width: number
  height: number
  paletteId: number
  objects: CompositionObject[]
}

interface Output {
  pts: int64
  duration: int64
  timeBase: AVRational
  width: number
  height: number
  rects: AVSubtitleRect[]
}

function clamp8(v: number) {
  return v < 0 ? 0 : (v > 255 ? 255 : Math.round(v))
}

/**
 * Limited-range YCbCr (as in the palette segment) to RGB: BT.709 for HD, BT.601 up to 576 lines (as FFmpeg).
 */
export function ycbcrToRgb(y: number, cb: number, cr: number, bt709: boolean): [number, number, number] {
  const l = (y - 16) * 255 / 219
  const u = (cb - 128) * 255 / 224
  const v = (cr - 128) * 255 / 224
  if (bt709) {
    return [clamp8(l + 1.5748 * v), clamp8(l - 0.187324 * u - 0.468124 * v), clamp8(l + 1.8556 * u)]
  }
  return [clamp8(l + 1.402 * v), clamp8(l - 0.344136 * u - 0.714136 * v), clamp8(l + 1.772 * u)]
}

/**
 * Run-length decoding of a PGS object into palette indices (width × height).
 */
export function decodePgsRle(rle: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height)
  let i = 0
  let x = 0
  let y = 0
  while (i < rle.length && y < height) {
    let color = rle[i++]
    let length = 1
    if (color === 0) {
      const flags = rle[i++]
      if (flags === 0) {
        // end of line
        x = 0
        y++
        continue
      }
      length = flags & 0x3f
      if (flags & 0x40) {
        length = (length << 8) | rle[i++]
      }
      color = (flags & 0x80) ? rle[i++] : 0
    }
    if (color && x < width) {
      const end = Math.min(width, x + length)
      out.fill(color, y * width + x, y * width + end)
    }
    x += length
  }
  return out
}

/**
 * HDMV PGS (S_HDMV/PGS in Matroska, stream 0x12 in M2TS, .sup files). A display set (presentation, window,
 * palette and object segments, then END) becomes one AVSubtitle with a bitmap per composition object; a display
 * set without objects clears the screen. PGS has no end time: the output has endsAtNext set.
 */
export default class PgsDecoder extends Decoder {

  private palettes: Map<number, Uint8Array>
  private objects: Map<number, PgsObject>
  private presentation: Presentation | null
  private presentationPts: int64
  private presentationTimeBase: AVRational
  private queue: Output[]

  constructor() {
    super()
    this.palettes = new Map()
    this.objects = new Map()
    this.presentation = null
    this.queue = []
  }

  public sendAVPacket(avpacket: pointer<AVPacket>): int32 {
    const data = getAVPacketData(avpacket)
    const timeBase = { num: avpacket.timeBase.num, den: avpacket.timeBase.den }
    let pos = 0
    while (pos + 3 <= data.length) {
      // .sup files prefix every segment with "PG", pts and dts
      if (data[pos] === 0x50 && data[pos + 1] === 0x47 && pos + 13 <= data.length) {
        pos += 10
      }
      const type = data[pos]
      const size = (data[pos + 1] << 8) | data[pos + 2]
      pos += 3
      if (pos + size > data.length) {
        break
      }
      const segment = data.subarray(pos, pos + size)
      pos += size
      switch (type) {
        case SegmentType.PRESENTATION:
          this.parsePresentation(segment)
          this.presentationPts = avpacket.pts
          this.presentationTimeBase = timeBase
          break
        case SegmentType.PALETTE:
          this.parsePalette(segment)
          break
        case SegmentType.OBJECT:
          this.parseObject(segment)
          break
        case SegmentType.END:
          this.output()
          break
        default:
          // window definitions only bound where objects may go
          break
      }
    }
    return 0
  }

  private parsePresentation(s: Uint8Array) {
    if (s.length < 11) {
      return
    }
    const state = s[7]
    if (state & 0x80) {
      // epoch start: everything defined before is gone
      this.objects.clear()
      this.palettes.clear()
    }
    const count = s[10]
    const objects: CompositionObject[] = []
    let p = 11
    for (let i = 0; i < count && p + 8 <= s.length; i++) {
      const flags = s[p + 3]
      const object: CompositionObject = {
        id: (s[p] << 8) | s[p + 1],
        forced: !!(flags & 0x40),
        x: (s[p + 4] << 8) | s[p + 5],
        y: (s[p + 6] << 8) | s[p + 7],
        crop: null
      }
      p += 8
      if (flags & 0x80 && p + 8 <= s.length) {
        object.crop = {
          x: (s[p] << 8) | s[p + 1],
          y: (s[p + 2] << 8) | s[p + 3],
          width: (s[p + 4] << 8) | s[p + 5],
          height: (s[p + 6] << 8) | s[p + 7]
        }
        p += 8
      }
      objects.push(object)
    }
    this.presentation = {
      width: (s[0] << 8) | s[1],
      height: (s[2] << 8) | s[3],
      paletteId: s[9],
      objects
    }
  }

  private parsePalette(s: Uint8Array) {
    if (s.length < 2) {
      return
    }
    const id = s[0]
    let palette = this.palettes.get(id)
    if (!palette) {
      palette = new Uint8Array(256 * 4)
      this.palettes.set(id, palette)
    }
    const bt709 = !this.presentation || this.presentation.height > 576
    for (let p = 2; p + 5 <= s.length; p += 5) {
      const index = s[p]
      const [r, g, b] = ycbcrToRgb(s[p + 1], s[p + 3], s[p + 2], bt709)
      palette[index * 4] = r
      palette[index * 4 + 1] = g
      palette[index * 4 + 2] = b
      palette[index * 4 + 3] = s[p + 4]
    }
  }

  private parseObject(s: Uint8Array) {
    if (s.length < 4) {
      return
    }
    const id = (s[0] << 8) | s[1]
    const sequence = s[3]
    if (sequence & 0x80) {
      if (s.length < 11) {
        return
      }
      // the length counts width and height (4 bytes) plus the run-length data
      const length = ((s[4] << 16) | (s[5] << 8) | s[6]) - 4
      const object: PgsObject = {
        width: (s[7] << 8) | s[8],
        height: (s[9] << 8) | s[10],
        rle: new Uint8Array(Math.max(0, length)),
        filled: 0
      }
      const chunk = s.subarray(11, 11 + object.rle.length)
      object.rle.set(chunk)
      object.filled = chunk.length
      this.objects.set(id, object)
    }
    else {
      const object = this.objects.get(id)
      if (object) {
        const chunk = s.subarray(4, 4 + object.rle.length - object.filled)
        object.rle.set(chunk, object.filled)
        object.filled += chunk.length
      }
    }
  }

  private output() {
    const presentation = this.presentation
    if (!presentation || this.presentationPts == null) {
      return
    }
    const palette = this.palettes.get(presentation.paletteId)
    const rects: AVSubtitleRect[] = []
    for (let i = 0; i < presentation.objects.length; i++) {
      const composition = presentation.objects[i]
      const object = this.objects.get(composition.id)
      if (!object || !palette || !object.width || !object.height) {
        continue
      }
      const indices = decodePgsRle(object.rle.subarray(0, object.filled), object.width, object.height)
      const crop = composition.crop || { x: 0, y: 0, width: object.width, height: object.height }
      const width = Math.min(crop.width, object.width - crop.x)
      const height = Math.min(crop.height, object.height - crop.y)
      if (width <= 0 || height <= 0) {
        continue
      }
      const rgba = new Uint8ClampedArray(width * height * 4)
      for (let row = 0; row < height; row++) {
        let src = (crop.y + row) * object.width + crop.x
        let dst = row * width * 4
        for (let col = 0; col < width; col++, src++, dst += 4) {
          const c = indices[src] * 4
          rgba[dst] = palette[c]
          rgba[dst + 1] = palette[c + 1]
          rgba[dst + 2] = palette[c + 2]
          rgba[dst + 3] = palette[c + 3]
        }
      }
      rects.push({
        type: AVSubtitleType.SUBTITLE_BITMAP,
        flags: composition.forced ? AV_SUBTITLE_FLAG_FORCED : 0,
        text: '',
        bitmap: { x: composition.x, y: composition.y, width, height, data: rgba }
      })
    }
    this.queue.push({
      pts: this.presentationPts,
      duration: 0n,
      timeBase: this.presentationTimeBase,
      width: presentation.width,
      height: presentation.height,
      rects
    })
    this.presentation = null
  }

  public receiveAVFrame(sub: AVSubtitle): int32 {
    if (!this.queue.length) {
      return 0
    }
    const item = this.queue.shift()!
    sub.pts = item.pts
    sub.duration = item.duration
    sub.timeBase.den = item.timeBase.den
    sub.timeBase.num = item.timeBase.num
    sub.width = item.width
    sub.height = item.height
    sub.endsAtNext = true
    for (let i = 0; i < item.rects.length; i++) {
      sub.rects.push(item.rects[i])
    }
    return 1
  }

  public flush(): int32 {
    this.presentation = null
    return 0
  }
}
