/*
 * libmedia wasm video decoder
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
  AVCodecParameterFlags,
  AVCodecID
} from '@libmedia/avutil'

import {
  type WebAssemblyResource,
  WebAssemblyRunner,
  mapUint8Array
} from '@libmedia/cheap'

import { logger, support, object, is, type Data } from '@libmedia/common'

export type WasmVideoDecoderOptions = {
  resource: WebAssemblyResource
  onReceiveAVFrame: (frame: pointer<AVFrame>) => void
  avframePool?: AVFramePool
}

/**
 * We leave some space between them for extensions (drop some
 * keyframes for intra-only or drop just some bidir frames). 
 */
export const enum AVDiscard {
  /**
   * discard nothing
   */
  AVDISCARD_NONE = -16,
  /**
   * discard useless packets like 0 size packets in avi
   */
  AVDISCARD_DEFAULT = 0,
  /**
   * discard all non reference
   */
  AVDISCARD_NONREF = 8,
  /**
   * discard all bidirectional frames
   */
  AVDISCARD_BIDIR = 16,
  /**
   * discard all non intra frames
   */
  AVDISCARD_NONINTRA = 24,
  /**
   * discard all frames except keyframes
   */
  AVDISCARD_NONKEY = 32,
  /**
   * discard all
   */
  AVDISCARD_ALL = 48
}

export default class WasmVideoDecoder {

  private options: WasmVideoDecoderOptions

  private decoder: WebAssemblyRunner

  private frame: pointer<AVFrame> = nullptr

  private parameters: pointer<AVCodecParameters> = nullptr

  private decoderOptions: pointer<AVDictionary> = nullptr

  private timeBase: AVRational | undefined

  private dtsQueue: int64[] = []

  // MPEG-4 Part 2, WMV3 and VC-1 without pts (AVI, ASF): what the decoder will skip, so that dtsQueue keeps one entry per output frame
  private discard: AVDiscard = AVDiscard.AVDISCARD_DEFAULT
  private refsSinceFlush: number = 0
  private packedBPending: boolean = false
  private vc1Sequence: Vc1Sequence | undefined

  constructor(options: WasmVideoDecoderOptions) {
    this.options = options
    this.decoder = new WebAssemblyRunner(this.options.resource)
  }

  private getAVFrame() {
    if (this.frame) {
      return this.frame
    }
    return this.frame = this.options.avframePool ? this.options.avframePool.alloc() : createAVFrame()
  }

  private outputAVFrame() {
    if (this.frame) {
      if ((this.parameters.flags & AVCodecParameterFlags.AV_CODECPAR_FLAG_NO_PTS)
        && this.dtsQueue.length
      ) {
        this.frame.pts = this.dtsQueue.shift()!
      }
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

  private async receiveAVFrameAsync() {
    return this.decoder.invokeAsync<int32>('decoder_receive', this.getAVFrame())
  }

  /**
   * 打开解码器
   * 
   * @param parameters 
   * @param threadCount 
   * @param opts 
   * @returns 
   */
  public async open(parameters: pointer<AVCodecParameters>, threadCount: number = 1, opts: Data = {}): Promise<int32> {
    await this.decoder.run(undefined, threadCount)
    let ret = 0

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

    if (support.jspi) {
      ret = await this.decoder.invokeAsync<int32>('decoder_open', parameters, nullptr, threadCount, optsP)
    }
    else {
      ret = this.decoder.invoke<int32>('decoder_open', parameters, nullptr, threadCount, optsP)
      await this.decoder.childThreadsReady()
    }

    this.decoderOptions = accessof(optsP)

    free(optsP)

    if (ret < 0) {
      logger.error(`open video decoder failed, ret: ${ret}`)
      return errorType.CODEC_NOT_SUPPORT
    }
    this.parameters = parameters
    this.timeBase = undefined
    this.dtsQueue.length = 0
    this.resetNoPtsState()
    return 0
  }

  /**
   * 同步解码
   * 
   * 多线程解码时可能会阻塞当前线程，若在浏览器环境请保证在 worker 中调用
   * 
   * @param avpacket 
   * @returns 
   */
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

    if (this.parameters.flags & AVCodecParameterFlags.AV_CODECPAR_FLAG_NO_PTS) {
      this.queueDts(avpacket)
    }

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

  /**
   * 异步解码
   * 
   * 支持在浏览器主线程中进行多线程解码，需要支持 JSPI 和 Atomics.waitAsync
   * 
   * @param avpacket 
   * @returns 
   */
  public async decodeAsync(avpacket: pointer<AVPacket>): Promise<int32> {
    if (!this.timeBase) {
      this.timeBase = {
        den: avpacket.timeBase.den,
        num: avpacket.timeBase.num
      }
    }

    let ret = await this.decoder.invokeAsync<int32>('decoder_decode', avpacket)

    if (ret) {
      return ret
    }

    if (this.parameters.flags & AVCodecParameterFlags.AV_CODECPAR_FLAG_NO_PTS) {
      this.queueDts(avpacket)
    }

    while (true) {
      ret = await this.receiveAVFrameAsync()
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

  /**
   * 刷出解码队列中所有缓存的帧
   * 
   * @returns 
   */
  public async flush(): Promise<int32> {
    this.decoder.invoke('decoder_flush')
    while (1) {
      const ret = this.receiveAVFrame()
      if (ret < 1) {
        // Packets that produce no frame can leave DTS entries after draining.
        this.dtsQueue.length = 0
        this.resetNoPtsState()
        return ret
      }
      this.outputAVFrame()
    }
    return 0
  }

  /**
   * 刷出解码队列中所有缓存的帧
   * 
   * 在浏览器环境主线程做多线程解码使用此方法，需要支持 JSPI 和 Atomics.waitAsync
   * 
   * @returns 
   */
  public async flushAsync(): Promise<int32> {
    await this.decoder.invokeAsync('decoder_flush')
    while (1) {
      const ret = await this.receiveAVFrameAsync()
      if (ret < 1) {
        this.dtsQueue.length = 0
        this.resetNoPtsState()
        return ret
      }
      this.outputAVFrame()
    }
    return 0
  }

  /**
   * 关闭解码器
   */
  public close() {
    this.decoder.invoke('decoder_close')
    this.decoder.destroy()

    if (this.frame) {
      this.options.avframePool ? this.options.avframePool.release(this.frame as pointer<AVFrameRef>) : destroyAVFrame(this.frame)
      this.frame = nullptr
    }

    this.parameters = nullptr

    if (this.decoderOptions) {
      avdict.freeAVDict2(this.decoderOptions)
      free(this.decoderOptions)
      this.decoderOptions = nullptr
    }
  }

  /**
   * 设置忽略解码帧类型
   * 
   * @param discard 
   */
  public setSkipFrameDiscard(discard: AVDiscard) {
    // Without pts the frames are stamped from dtsQueue in output order, which only stays right when the frames the
    // decoder skips are known (queueDts). That is done for MPEG-4 Part 2, WMV3 and VC-1; for the other codecs without
    // pts (H.264, HEVC, MPEG-2 in AVI) skipping non-reference frames would shift every later timestamp, so it is not applied.
    if ((this.parameters?.flags & AVCodecParameterFlags.AV_CODECPAR_FLAG_NO_PTS)
      && this.parameters.codecId !== AVCodecID.AV_CODEC_ID_MPEG4
      && this.parameters.codecId !== AVCodecID.AV_CODEC_ID_WMV3
      && this.parameters.codecId !== AVCodecID.AV_CODEC_ID_VC1
      && discard > AVDiscard.AVDISCARD_DEFAULT
      && discard < AVDiscard.AVDISCARD_NONINTRA
    ) {
      discard = AVDiscard.AVDISCARD_DEFAULT
    }
    this.discard = discard
    this.decoder.invoke('decoder_discard', discard)
  }

  private resetNoPtsState() {
    this.refsSinceFlush = 0
    this.packedBPending = false
    this.vc1Sequence = undefined
  }

  /**
   * Without pts (AVI) every packet puts its dts in dtsQueue and every output frame takes the smallest one: with one frame
   * out per packet that gives the frames their presentation order. A B-VOP the decoder skips (AVDISCARD_NONREF or BIDIR,
   * or no two reference frames since the flush, as after a seek into an open GOP) gives no frame: its dts would be left
   * over and every later frame would get the time of an earlier one (after a seek, all of them before the target). A
   * B-frame is shown right after it is decoded, so its slot is the dts of the packet decoded before it: the newest entry
   * of the queue is moved on to this packet's dts instead of adding one. Packed bitstream (DivX/Xvid "P+B" in one chunk)
   * decodes the B-VOP with the next packet.
   */
  private queueDts(avpacket: pointer<AVPacket>) {
    const codecId = this.parameters.codecId
    if (codecId === AVCodecID.AV_CODEC_ID_MPEG4
      || codecId === AVCodecID.AV_CODEC_ID_WMV3
      || codecId === AVCodecID.AV_CODEC_ID_VC1
    ) {
      let isB = false
      const data = mapUint8Array(avpacket.data, reinterpret_cast<size>(avpacket.size))
      if (codecId !== AVCodecID.AV_CODEC_ID_MPEG4) {
        if (!this.vc1Sequence) {
          this.vc1Sequence = vc1ParseSequence(this.parameters.extradata
            ? mapUint8Array(this.parameters.extradata, reinterpret_cast<size>(this.parameters.extradataSize))
            : new Uint8Array(0))
        }
        isB = vc1IsB(data, this.vc1Sequence)
        if (!isB) {
          this.refsSinceFlush++
        }
      }
      else if (this.packedBPending) {
        this.packedBPending = false
        isB = true
      }
      else {
        const types = mpeg4VopTypes(data)
        if (types.length) {
          isB = types[0] === MPEG4_VOP_B
          if (!isB) {
            this.refsSinceFlush++
          }
          this.packedBPending = types.length > 1 && types[types.length - 1] === MPEG4_VOP_B
        }
      }
      const skipped = isB
        && (this.refsSinceFlush < 2
          || this.discard >= AVDiscard.AVDISCARD_NONREF && this.discard < AVDiscard.AVDISCARD_NONINTRA
        )
      if (skipped && this.dtsQueue.length) {
        this.dtsQueue[this.dtsQueue.length - 1] = avpacket.dts
        return
      }
    }
    this.dtsQueue.push(avpacket.dts)
  }

  /**
   * 获取子线程数量
   * 
   * @returns 
   */
  public getChildThreadCount() {
    if (this.decoder) {
      return this.decoder.getChildThreadCount()
    }
    return 0
  }
}

const MPEG4_VOP_B = 2

/**
 * vop_coding_type (0 I, 1 P, 2 B, 3 S) of every VOP (start code 00 00 01 B6) in an MPEG-4 Part 2 packet
 */
function mpeg4VopTypes(data: Uint8Array) {
  const types: number[] = []
  for (let i = 0; i + 4 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      if (data[i + 3] === 0xb6) {
        types.push(data[i + 4] >>> 6)
      }
      i += 2
    }
  }
  return types
}

/** What the frame type is read with (SMPTE 421M sequence header; WMV3 has a short form of it as extradata) */
interface Vc1Sequence {
  advanced: boolean
  interlace: boolean
  finterpflag: boolean
  rangered: boolean
  bFrames: boolean
}

/** Bits of up to `length` bytes of VC-1 from offset, without the emulation prevention bytes (advanced profile) */
function vc1Bits(data: Uint8Array, offset: number, length: number, escaped: boolean) {
  let bits = ''
  let zeros = 0
  for (let i = offset; i < data.length && length > 0; i++) {
    if (escaped && zeros >= 2 && data[i] === 3) {
      zeros = 0
      continue
    }
    zeros = data[i] ? 0 : zeros + 1
    bits += data[i].toString(2).padStart(8, '0')
    length--
  }
  return bits
}

/** Offset after the start code 00 00 01 `code`, -1 without one */
function vc1AfterStartCode(data: Uint8Array, code: number) {
  for (let i = 0; i + 3 < data.length; i++) {
    if (!data[i] && !data[i + 1] && data[i + 2] === 1 && data[i + 3] === code) {
      return i + 4
    }
  }
  return -1
}

function vc1ParseSequence(extradata: Uint8Array): Vc1Sequence {
  const start = vc1AfterStartCode(extradata, 0x0f)
  if (start >= 0) {
    // profile 2, level 3, chroma 2, frame rate 3, bit rate 5, postproc 1, width 12, height 12, broadcast 1, interlace 1
    const bits = vc1Bits(extradata, start, 8, true)
    return { advanced: true, interlace: bits[41] === '1', finterpflag: false, rangered: false, bFrames: true }
  }
  const bits = vc1Bits(extradata, 0, 4, false).padEnd(32, '0')
  return {
    advanced: false,
    interlace: false,
    rangered: bits[24] === '1',
    bFrames: bits.slice(25, 28) !== '000',
    finterpflag: bits[30] === '1'
  }
}

/** Whether the frame in the packet is a B (or BI) one: shown right after it is decoded, and never a reference */
function vc1IsB(data: Uint8Array, sequence: Vc1Sequence) {
  if (!sequence.bFrames) {
    return false
  }
  if (!sequence.advanced) {
    // interpfrm?, frame counter 2, rangeredfrm?, then 1: P, 01: I, 00: B
    const at = (sequence.finterpflag ? 1 : 0) + 2 + (sequence.rangered ? 1 : 0)
    return vc1Bits(data, 0, 1, false).slice(at, at + 2) === '00'
  }
  let offset = 0
  if (!data[0] && !data[1] && data[2] === 1) {
    offset = vc1AfterStartCode(data, 0x0d)
    if (offset < 0) {
      return false
    }
  }
  let bits = vc1Bits(data, offset, 2, true)
  if (sequence.interlace) {
    // 0: progressive, 10: interlaced frame, 11: two fields, with the types of both in 3 bits (1xx: B or BI)
    if (bits.startsWith('11')) {
      return bits[2] === '1'
    }
    bits = bits.slice(bits[0] === '0' ? 1 : 2)
  }
  // 0: P, 10: B, 110: I, 1110: BI, 1111: skipped P
  return bits.startsWith('10') || bits.startsWith('1110')
}
