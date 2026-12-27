/*
 * libmedia wasm audio decoder
 *
 * 版权所有 (C) 2024 赵高兴
 * Copyright (C) 2024 Gaoxing Zhao
 *
 * Modified for StellaPlay (https://github.com/lunosat/libmedia), 2026-12; see CHANGES-stellaplay.md
 *
 * 此文件是 libmedia 的一部分
 * This file is part of libmedia.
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

import {
  type AVCodecParameters,
  type AVPacket,
  type AVFramePool,
  type AVFrameRef,
  type AVFrame,
  createAVFrame,
  destroyAVFrame,
  AVDictionary,
  avdict,
  avMallocz,
  errorType,
  type AVRational,
  NOPTS_VALUE_BIGINT
} from '@libmedia/avutil'

import {
  type WebAssemblyResource,
  WebAssemblyRunner
} from '@libmedia/cheap'

import { logger, support, object, is, type Data } from '@libmedia/common'

/** FFmpeg's AV_NOPTS_VALUE is INT64_MIN; NOPTS_VALUE_BIGINT here is -1. */
const FFMPEG_NOPTS_VALUE = -(1n << 63n)

export type WasmAudioDecoderOptions = {
  resource: WebAssemblyResource
  onReceiveAVFrame: (frame: pointer<AVFrame>) => void
  avframePool?: AVFramePool
}

export default class WasmAudioDecoder {

  private options: WasmAudioDecoderOptions

  private decoder: WebAssemblyRunner

  private frame: pointer<AVFrame> = nullptr

  private decoderOptions: pointer<AVDictionary> = nullptr

  private timeBase: AVRational | undefined

  // Times of the frames of the packet being decoded (see stampFrame)
  private sourcePts: int64 = NOPTS_VALUE_BIGINT
  private packetPts: int64 = NOPTS_VALUE_BIGINT
  private samplesSincePts: number = 0

  constructor(options: WasmAudioDecoderOptions) {
    this.options = options
    this.decoder = new WebAssemblyRunner(options.resource)
  }

  private getAVFrame() {
    if (this.frame) {
      return this.frame
    }
    return this.frame = this.options.avframePool ? this.options.avframePool.alloc() : createAVFrame()
  }

  /**
   * A packet with several frames (WMA superframes) has one pts, and FFmpeg gives it to the first frame only (the others
   * have none, or the same one): each of the others starts where the one before it ends.
   */
  private stampFrame() {
    const pts = this.frame.pts === FFMPEG_NOPTS_VALUE ? NOPTS_VALUE_BIGINT : this.frame.pts
    if (this.samplesSincePts
      && this.packetPts !== NOPTS_VALUE_BIGINT
      && (pts === NOPTS_VALUE_BIGINT || pts === this.sourcePts)
      && this.frame.sampleRate > 0
    ) {
      this.frame.pts = this.packetPts + static_cast<int64>(Math.round(
        this.samplesSincePts * this.timeBase!.den / (this.frame.sampleRate * this.timeBase!.num)
      ))
    }
    else {
      if (pts === NOPTS_VALUE_BIGINT) {
        this.frame.pts = this.packetPts
      }
      this.sourcePts = pts
      this.packetPts = this.frame.pts
      this.samplesSincePts = 0
    }
    this.samplesSincePts += this.frame.nbSamples
  }

  private outputAVFrame() {
    if (this.frame) {
      this.stampFrame()
      if (this.options.onReceiveAVFrame) {
        this.frame.timeBase.den = this.timeBase!.den
        this.frame.timeBase.num = this.timeBase!.num
        this.options.onReceiveAVFrame(this.frame)
      }
      else {
        this.options.avframePool ? this.options.avframePool.release(this.frame as pointer<AVFrameRef>) : destroyAVFrame(this.frame)
      }

      this.frame = nullptr
    }
  }

  private receiveAVFrame() {
    return this.decoder.invoke<int32>('decoder_receive', this.getAVFrame())
  }

  public async open(parameters: pointer<AVCodecParameters>, opts: Data = {}): Promise<int32> {
    await this.decoder.run()

    const optsP = reinterpret_cast<pointer<pointer<AVDictionary>>>(malloc(sizeof(pointer)))

    accessof(optsP) <- nullptr

    if (object.keys(opts).length) {
      if (this.decoderOptions) {
        avdict.freeAVDict2(this.decoderOptions)
        free(this.decoderOptions)
        this.decoderOptions = nullptr
      }
      this.decoderOptions = reinterpret_cast<pointer<AVDictionary>>(avMallocz(sizeof(AVDictionary)))
      object.each(opts, (value, key) => {
        if (is.string(value) || is.string(key)) {
          avdict.avDictSet(this.decoderOptions, key, value)
        }
      })
      accessof(optsP) <- this.decoderOptions
    }

    let ret = 0
    if (support.jspi) {
      ret = await this.decoder.invokeAsync<int32>('decoder_open', parameters, nullptr, 1, optsP)
    }
    else {
      ret = this.decoder.invoke<int32>('decoder_open', parameters, nullptr, 1, optsP)
      await this.decoder.childThreadsReady()
    }

    this.decoderOptions = accessof(optsP)

    free(optsP)

    if (ret < 0) {
      logger.error(`open audio decoder failed, ret: ${ret}`)
      return errorType.CODEC_NOT_SUPPORT
    }

    this.timeBase = undefined

    return 0
  }

  public decode(avpacket: pointer<AVPacket>): int32 {

    if (!this.timeBase) {
      this.timeBase = {
        den: avpacket.timeBase.den,
        num: avpacket.timeBase.num
      }
    }

    let ret = this.decoder.invoke<int32>('decoder_decode', avpacket)

    if (ret) {
      return ret
    }

    this.packetPts = avpacket.pts
    this.samplesSincePts = 0

    while (true) {
      ret = this.receiveAVFrame()
      if (ret === 1) {
        this.outputAVFrame()
      }
      else if (ret < 0) {
        return ret
      }
      else {
        break
      }
    }

    return 0
  }

  public async flush(): Promise<int32> {
    this.decoder.invoke('decoder_flush')
    while (1) {
      const ret = this.receiveAVFrame()
      if (ret < 1) {
        return ret
      }
      this.outputAVFrame()
    }
    return 0
  }

  public close() {
    this.decoder.invoke('decoder_close')
    this.decoder.destroy()

    if (this.frame) {
      this.options.avframePool ? this.options.avframePool.release(this.frame as pointer<AVFrameRef>) : destroyAVFrame(this.frame)
      this.frame = nullptr
    }
    if (this.decoderOptions) {
      avdict.freeAVDict2(this.decoderOptions)
      free(this.decoderOptions)
      this.decoderOptions = nullptr
    }
  }
}
