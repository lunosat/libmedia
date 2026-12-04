/*
 * libmedia AVSubtitle defined
 *
 * 版权所有 (C) 2024 赵高兴
 * Copyright (C) 2024 Gaoxing Zhao
 *
 * 此文件是 libmedia 的一部分
 * This file is part of libmedia.
 *
 * Modified for StellaPlay (https://github.com/lunosat/libmedia), 2026-12; see CHANGES-stellaplay.md
 * 
 * libmedia 是自由软件；您可以根据 GNU Lesser General Public License（GNU LGPL）3.1
 * 或任何其更新的版本条款重新分发或修改它
 * libmedia is free software; you can redistribute it and/or
 * modify it under the terms of the GNU Lesser General Public
 * License as published by the Free Software Foundation; either
 * version 3.1 of the License, or (at your option) any later version.
 * 
 * libmedia 希望能够为您提供帮助，但不提供任何明示或暗示的担保，包括但不限于适销性或特定用途的保证
 * 您应自行承担使用 libmedia 的风险，并且需要遵守 GNU Lesser General Public License 中的条款和条件。
 * libmedia is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * Lesser General Public License for more details.
 *
 */

import type { AVRational } from './rational'

export const enum AVSubtitleType {
  SUBTITLE_NONE,
  /**
   * Plain text, the text field must be set by the decoder and is
   * authoritative. ass and pict fields may contain approximations.
   */
  SUBTITLE_TEXT,

  /**
   * Formatted webvtt, the ass field must be set by the decoder and is
   * authoritative. pict and text fields may contain approximations.
   */
  SUBTITLE_WEBVTT,
  /**
   * Formatted text, the ass field must be set by the decoder and is
   * authoritative. pict and text fields may contain approximations.
   */
  SUBTITLE_ASS,
  /**
   * A bitmap (PGS, VobSub): the bitmap field must be set by the decoder. Appended after the upstream values.
   */
  SUBTITLE_BITMAP
}

/**
 * AVSubtitleRect.flags: shown even when subtitles are off (forced)
 */
export const AV_SUBTITLE_FLAG_FORCED = 0x00000001

export interface AVSubtitleBitmap {
  /**
   * position and size in the coordinate space of AVSubtitle.width × AVSubtitle.height
   */
  x: int32
  y: int32
  width: int32
  height: int32
  /**
   * RGBA, width × height × 4 bytes, not premultiplied
   */
  data: Uint8ClampedArray
}

export interface AVSubtitleRect {
  flags: int32
  type: AVSubtitleType
  text: string
  bitmap?: AVSubtitleBitmap
}

export interface AVSubtitle {
  pts: int64
  duration: int64
  timeBase: AVRational
  rects: AVSubtitleRect[]
  /**
   * Size of the canvas the bitmap rects refer to (the video size for PGS and VobSub)
   */
  width?: int32
  height?: int32
  /**
   * Bitmap subtitles often do not know their end: a subtitle with this set ends when the next one of the
   * same stream starts (an empty one only ends the previous). duration is then a provisional upper bound.
   */
  endsAtNext?: boolean
}
