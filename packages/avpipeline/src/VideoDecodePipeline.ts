/*
 * libmedia VideoDecodePipeline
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

import {
  type RpcMessage,
  IPCPort,
  REQUEST
} from '@libmedia/common/network'

import {
  type AVFrameRef,
  compileResource,
  type AVCodecParametersSerialize,
  type AVPacketSerialize,
  unserializeAVCodecParameters,
  unserializeAVPacket,
  avFree,
  avMalloc,
  avMallocz,
  copyCodecParameters,
  freeCodecParameters,
  errorType,
  AVCodecParameters,
  type AVPacketPool,
  type AVPacketRef,
  AVPacketPoolImpl,
  AVFramePoolImpl,
  intread,
  getAVPacketSideData,
  NOPTS_VALUE,
  NOPTS_VALUE_BIGINT,
  avQ2D,
  avRescaleQ2,
  AVCodecID,
  AVPacketSideDataType,
  AVPacketFlags
} from '@libmedia/avutil'

import {
  AV_MILLI_TIME_BASE_Q,
  h264,
  hevc,
  vvc
} from '@libmedia/avutil/internal'

import {
  isPointer,
  type WebAssemblyResource,
  type Mutex,
  type List,
  memcpy
} from '@libmedia/cheap'

import {
  is,
  array,
  logger,
  support,
  getTimestamp,
  isWorker,
  browser
} from '@libmedia/common'

import {
  IOError
} from '@libmedia/common/io'

import {
  Sleep
} from '@libmedia/common/timer'

import {
  WasmVideoDecoder,
  AVDiscard,
  WebVideoDecoder
} from '@libmedia/avcodec'

import type { TaskOptions } from './Pipeline'
import Pipeline from './Pipeline'

import type { AlphaVideoFrame } from './struct/type'
import { isAlphaVideoFrame } from './util'

import type { Data } from '@libmedia/common'


/** FFmpeg AVERROR_INVALIDDATA (FFERRTAG('I','N','D','A')) */
const AVERROR_INVALIDDATA = -1094995529
/** invalid packets in a row that are skipped before the decode fails */
const MAX_INVALID_DATA_RUN = 64
export interface VideoDecodeTaskOptions extends TaskOptions {
  resource: ArrayBuffer | WebAssemblyResource
  enableHardware: boolean
  avpacketList: pointer<List<pointer<AVPacketRef>>>
  avpacketListMutex: pointer<Mutex>
  avframeList: pointer<List<pointer<AVFrameRef>>>
  avframeListMutex: pointer<Mutex>
  preferWebCodecs?: boolean
  preferLatency?: boolean
  keepAlpha?: boolean
}

type SelfTask = Omit<VideoDecodeTaskOptions, 'resource'> & {
  resource: WebAssemblyResource
  leftIPCPort: IPCPort
  rightIPCPort: IPCPort

  softwareDecoder: WasmVideoDecoder | WebVideoDecoder
  softwareDecoderOpened: boolean
  hardwareDecoder?: WebVideoDecoder
  targetDecoder: WasmVideoDecoder | WebVideoDecoder

  frameCaches: (pointer<AVFrameRef> | VideoFrame | AlphaVideoFrame)[]
  inputEnd: boolean

  needKeyFrame: boolean

  /** StellaPlay: packets in a row the wasm decoder rejected as invalid data (skipped up to MAX_INVALID_DATA_RUN) */
  invalidDataRun: number

  parameters: pointer<AVCodecParameters>

  hardwareRetryCount: number

  lastDecodeTimestamp: number

  firstDecoded: boolean

  decoderFallbackReady: Promise<number>

  avframePool: AVFramePoolImpl
  avpacketPool: AVPacketPool

  wasmDecoderOptions?: Data
  discard: AVDiscard
  playRate: double

  // 自动丢帧（解码跟不上时跳过非参考帧）
  // automatic frame skipping (skip non-reference frames while decoding falls behind)
  appliedDiscard: AVDiscard
  autoDiscard: boolean
  autoLateSince: number
  autoOkSince: number
  autoHold: number
  autoOffAt: number
  // the time (ms) a seek goes to: the non-reference frames before it are skipped by the software decoder
  seekTimestamp: int64
  seekSkipping: boolean
}

// 自动丢帧：落后持续多久开启，赶上后最少/最多保持多久
// automatic frame skipping: how long late before turning on, shortest/longest hold after catching up
const AUTO_DISCARD_ENTER = 300
const AUTO_DISCARD_HOLD_MIN = 3000
const AUTO_DISCARD_HOLD_MAX = 30000

export interface VideoDecodeTaskInfo {
  codecId: AVCodecID
  width: int32
  height: int32
  framerate: float
  hardware: boolean
}

export default class VideoDecodePipeline extends Pipeline {

  declare tasks: Map<string, SelfTask>

  constructor() {
    super()
  }

  private createWebCodecDecoder(task: SelfTask, enableHardwareAcceleration: boolean = true) {
    return new WebVideoDecoder({
      onError: (error) => {
        if (task.hardwareRetryCount > 3 || !task.firstDecoded) {
          if (task.targetDecoder === task.hardwareDecoder) {
            task.targetDecoder = task.softwareDecoder
            task.hardwareDecoder.close()
            task.hardwareDecoder = null
            task.decoderFallbackReady = this.openSoftwareDecoder(task)
            logger.warn(`video decode error by hardware decoder(${task.hardwareRetryCount}), taskId: ${task.taskId}, error: ${error}, try to fallback to software decoder`)
          }
          else if (task.targetDecoder === task.softwareDecoder) {
            task.softwareDecoder.close()
            task.softwareDecoder = this.createWasmcodecDecoder(task, task.resource)
            task.targetDecoder = task.softwareDecoder
            task.softwareDecoderOpened = false
            task.decoderFallbackReady = this.openSoftwareDecoder(task)
            logger.warn(`video decode error by software(webcodecs) decoder(${task.hardwareRetryCount}), taskId: ${task.taskId}, error: ${error}, try to fallback to software(wasm) decoder`)
          }
        }
        else {
          task.hardwareRetryCount++
          if (task.targetDecoder === task.hardwareDecoder) {
            logger.info(`retry open hardware decoder(${task.hardwareRetryCount}), taskId: ${task.taskId}`)
            task.decoderFallbackReady = task.hardwareDecoder.open(task.parameters)
          }
          else if (task.targetDecoder === task.softwareDecoder) {
            logger.info(`retry open software(webcodecs) decoder(${task.hardwareRetryCount}), taskId: ${task.taskId}`)
            task.decoderFallbackReady = task.softwareDecoder.open(task.parameters)
          }
        }
        task.needKeyFrame = true
        task.leftIPCPort.request('requestKeyframe')
      },
      onReceiveVideoFrame(frame, alpha) {
        if (alpha) {
          (frame as AlphaVideoFrame).alpha = alpha
        }
        task.firstDecoded = true
        task.frameCaches.push(frame)
        task.stats.videoFrameDecodeCount++
        if (task.lastDecodeTimestamp !== NOPTS_VALUE) {
          task.stats.videoFrameDecodeIntervalMax = Math.max(
            getTimestamp() - task.lastDecodeTimestamp,
            task.stats.videoFrameDecodeIntervalMax
          )
          task.lastDecodeTimestamp = NOPTS_VALUE
        }
      },
      enableHardwareAcceleration,
      optimizeForLatency: task.preferLatency,
      alpha: task.keepAlpha ? 'keep' : 'discard'
    })
  }

  private createWasmcodecDecoder(task: SelfTask, resource: WebAssemblyResource) {
    return new WasmVideoDecoder({
      resource: resource,
      onReceiveAVFrame(avframe) {
        task.firstDecoded = true
        task.frameCaches.push(reinterpret_cast<pointer<AVFrameRef>>(avframe))
        task.stats.videoFrameDecodeCount++
        if (task.lastDecodeTimestamp !== NOPTS_VALUE) {
          task.stats.videoFrameDecodeIntervalMax = Math.max(
            getTimestamp() - task.lastDecodeTimestamp,
            task.stats.videoFrameDecodeIntervalMax
          )
          task.lastDecodeTimestamp = NOPTS_VALUE
        }
      },
      avframePool: task.avframePool
    })
  }

  private async pullAVPacketInternal(task: SelfTask, leftIPCPort: IPCPort) {
    const result = await leftIPCPort.request<pointer<AVPacketRef> | AVPacketSerialize>('pull')
    if (is.number(result) || isPointer(result)) {
      return result as pointer<AVPacketRef>
    }
    else {
      const avpacket = task.avpacketPool.alloc()
      unserializeAVPacket(result, avpacket)
      return avpacket
    }
  }

  private async createTask(options: VideoDecodeTaskOptions): Promise<number> {

    assert(options.leftPort)
    assert(options.rightPort)

    const leftIPCPort = new IPCPort(options.leftPort)
    const rightIPCPort = new IPCPort(options.rightPort)
    const frameCaches: (pointer<AVFrameRef> | VideoFrame)[] = []

    const avframePool = new AVFramePoolImpl(accessof(options.avframeList), options.avframeListMutex)

    const task: SelfTask = {
      ...options,
      resource: await compileResource(options.resource, true),
      leftIPCPort,
      rightIPCPort,
      softwareDecoder: null,
      hardwareDecoder: null,
      frameCaches,
      inputEnd: false,
      targetDecoder: null,
      needKeyFrame: true,
      invalidDataRun: 0,
      parameters: nullptr,
      hardwareRetryCount: 0,
      lastDecodeTimestamp: 0,
      firstDecoded: false,
      decoderFallbackReady: null,
      softwareDecoderOpened: false,
      discard: AVDiscard.AVDISCARD_DEFAULT,
      playRate: 1,
      appliedDiscard: AVDiscard.AVDISCARD_DEFAULT,
      autoDiscard: false,
      autoLateSince: 0,
      autoOkSince: 0,
      autoHold: AUTO_DISCARD_HOLD_MIN,
      autoOffAt: 0,
      seekTimestamp: NOPTS_VALUE_BIGINT,
      seekSkipping: false,

      avframePool,
      avpacketPool: new AVPacketPoolImpl(accessof(options.avpacketList), options.avpacketListMutex)
    }

    task.softwareDecoder = task.resource
      ? this.createWasmcodecDecoder(task, task.resource)
      : (support.videoDecoder ? this.createWebCodecDecoder(task, false) : null)

    if (!task.softwareDecoder) {
      logger.error('software decoder not support')
      return errorType.INVALID_OPERATE
    }

    if (support.videoDecoder && options.enableHardware) {
      task.hardwareDecoder = this.createWebCodecDecoder(task)
    }

    task.targetDecoder = task.hardwareDecoder || task.softwareDecoder

    this.tasks.set(options.taskId, task)

    function replyFrame(request: RpcMessage, frame: pointer<AVFrameRef> | VideoFrame | AlphaVideoFrame) {
      if (is.number(frame) || isPointer(frame)) {
        rightIPCPort.reply(request, frame)
      }
      else if (isAlphaVideoFrame(frame)) {
        rightIPCPort.reply(request, { ref: frame, alpha: frame.alpha, realColorSpace: frame.realColorSpace }, null, [frame, frame.alpha])
      }
      else if (frame.realColorSpace) {
        rightIPCPort.reply(request, { ref: frame, realColorSpace: frame.realColorSpace }, null, [frame])
      }
      else {
        rightIPCPort.reply(request, frame, null, [frame])
      }
    }

    rightIPCPort.on(REQUEST, async (request: RpcMessage) => {
      switch (request.method) {
        case 'pull': {
          if (frameCaches.length) {
            replyFrame(request, frameCaches.shift())
            break
          }
          else if (!task.inputEnd) {
            while (true) {
              if (frameCaches.length) {
                replyFrame(request, frameCaches.shift())
                break
              }

              if (task.decoderFallbackReady) {
                let ret = await task.decoderFallbackReady
                if (ret) {
                  if (task.targetDecoder === task.hardwareDecoder) {
                    task.targetDecoder = task.softwareDecoder
                    task.hardwareDecoder.close()
                    task.hardwareDecoder = null
                    logger.warn(`video decode error by hardware decoder(${task.hardwareRetryCount}), taskId: ${task.taskId}, error: ${ret}, try to fallback to software decoder`)
                    ret = await this.openSoftwareDecoder(task)
                  }
                  if (ret) {
                    logger.info(`video decoder open error, taskId: ${task.taskId}`)
                    rightIPCPort.reply(request, errorType.CODEC_NOT_SUPPORT)
                    break
                  }
                }
                task.decoderFallbackReady = null
              }
              if (task.lastDecodeTimestamp === NOPTS_VALUE) {
                task.lastDecodeTimestamp = getTimestamp()
              }
              const avpacket = await this.pullAVPacketInternal(task, leftIPCPort)

              if (avpacket === IOError.END) {
                if (task.targetDecoder === task.hardwareDecoder) {
                  // 硬解的 flush 有时会卡主，这里设置 2 秒超时，若超时只能丢弃还未 flush 出来的帧了
                  let ret = await Promise.race([
                    new Sleep(2),
                    task.targetDecoder.flush()
                  ])
                  if (ret) {
                    logger.warn(`video hardware decoder flush failed, ignore it, taskId: ${task.taskId}`)
                  }
                }
                else {
                  await task.targetDecoder.flush()
                }
                task.inputEnd = true
                // 等待 flush 出的帧入队
                if (task.targetDecoder === task.hardwareDecoder) {
                  await new Sleep(0)
                }
                if (frameCaches.length) {
                  replyFrame(request, frameCaches.shift())
                  break
                }
                else {
                  logger.info(`video decoder ended, taskId: ${task.taskId}`)
                  rightIPCPort.reply(request, IOError.END)
                  break
                }
              }
              else if (avpacket > 0) {
                if (task.needKeyFrame) {
                  if ((avpacket.flags & AVPacketFlags.AV_PKT_FLAG_KEY)
                      // h264 强制判断 nalu type 某些码流封装层的关键帧标志是错误的 
                      && task.parameters.codecId !== AVCodecID.AV_CODEC_ID_H264
                    || task.parameters.codecId === AVCodecID.AV_CODEC_ID_H264
                      && h264.isRAP(
                        avpacket,
                        task.parameters.extradata
                          ? ((intread.r8(task.parameters.extradata + 4) & 0x03) + 1)
                          : 4
                      )
                    || task.parameters.codecId === AVCodecID.AV_CODEC_ID_HEVC
                      && hevc.isRAP(
                        avpacket,
                        task.parameters.extradata
                          ? ((intread.r8(task.parameters.extradata + 21) & 0x03) + 1)
                          : 4
                      )
                    || task.parameters.codecId === AVCodecID.AV_CODEC_ID_VVC
                      && vvc.isRAP(
                        avpacket,
                        task.parameters.extradata
                          ? (((intread.r8(task.parameters.extradata) >>> 1) & 0x03) + 1)
                          : 4
                      )
                  ) {
                    task.needKeyFrame = false
                    avpacket.flags |= AVPacketFlags.AV_PKT_FLAG_KEY
                  }
                  else {
                    // 需要关键帧但不是，跳过继续请求新的 avpacket
                    if (defined(ENABLE_LOG_TRACE)) {
                      logger.trace(`skip the packet because of not got one keyframe, dts: ${avpacket.dts}(${
                        avRescaleQ2(avpacket.dts, addressof(avpacket.timeBase), AV_MILLI_TIME_BASE_Q)
                      }ms) taskId: ${task.taskId}`)
                    }
                    task.avpacketPool.release(avpacket)
                    continue
                  }
                }
                if (task.targetDecoder === task.softwareDecoder) {
                  if (task.seekTimestamp !== NOPTS_VALUE_BIGINT) {
                    this.skipBeforeSeekTimestamp(task, avpacket)
                  }
                  this.updateAutoDiscard(task)
                }
                let ret = task.targetDecoder.decode(avpacket)

                if (avpacket.flags & AVPacketFlags.AV_PKT_FLAG_KEY) {
                  // 更新 task.parameters 到最新的 extradata
                  const element = getAVPacketSideData(avpacket, AVPacketSideDataType.AV_PKT_DATA_NEW_EXTRADATA)
                  if (element !== nullptr) {
                    if (task.parameters.extradata) {
                      avFree(task.parameters.extradata)
                    }
                    task.parameters.extradataSize = static_cast<int32>(element.size)
                    task.parameters.extradata = avMalloc(element.size)
                    memcpy(task.parameters.extradata, element.data, element.size)
                  }
                }

                if (ret < 0) {
                  task.stats.videoDecodeErrorPacketCount++
                  // StellaPlay: a packet the wasm decoder rejects as invalid data (a damaged frame, a B-frame whose
                  // reference is gone) is skipped, as FFmpeg players do; before, the first one ended the video. Only a
                  // long run of them still fails.
                  if (!(task.targetDecoder instanceof WebVideoDecoder)
                    && ret === AVERROR_INVALIDDATA
                    && ++task.invalidDataRun <= MAX_INVALID_DATA_RUN
                  ) {
                    logger.warn(`skip a packet the decoder rejected (invalid data), taskId: ${options.taskId}`)
                    task.avpacketPool.release(avpacket)
                    continue
                  }
                  // 硬解或者 webcodecs 软解失败
                  if ((task.targetDecoder instanceof WebVideoDecoder) && task.softwareDecoder) {

                    logger.warn(`video decode error from hardware, taskId: ${task.taskId}, error: ${ret}, try to fallback to software decoder`)

                    if (task.targetDecoder === task.hardwareDecoder) {
                      task.hardwareDecoder.close()
                      task.hardwareDecoder = null
                    }
                    else if (task.resource) {
                      task.softwareDecoder.close()
                      task.softwareDecoder = this.createWasmcodecDecoder(task, task.resource)
                      task.softwareDecoderOpened = false
                    }
                    else {
                      logger.error(`cannot fallback to wasm video decoder because of resource not found , taskId: ${options.taskId}`)
                      rightIPCPort.reply(request, errorType.CODEC_NOT_SUPPORT)
                      break
                    }

                    try {
                      await this.openSoftwareDecoder(task)
                      task.targetDecoder = task.softwareDecoder
                    }
                    catch (error) {
                      logger.error(`video software decoder open error, taskId: ${options.taskId}`)
                      rightIPCPort.reply(request, errorType.CODEC_NOT_SUPPORT)
                      break
                    }

                    if (avpacket.flags & AVPacketFlags.AV_PKT_FLAG_KEY) {
                      ret = task.targetDecoder.decode(avpacket)
                      if (ret >= 0) {
                        task.avpacketPool.release(avpacket)
                        continue
                      }
                      // webcodecs 软解失败，回退到 wasm 软解
                      if ((task.targetDecoder instanceof WebVideoDecoder) && task.resource) {

                        logger.warn(`video decode error by webcodecs soft decoder, taskId: ${task.taskId}, error: ${ret}, try to fallback to wasm software decoder`)

                        task.softwareDecoder.close()
                        task.softwareDecoder = this.createWasmcodecDecoder(task, task.resource)
                        task.softwareDecoderOpened = false
                        try {
                          await this.openSoftwareDecoder(task)
                          task.targetDecoder = task.softwareDecoder
                        }
                        catch (error) {
                          logger.error(`video wasm software decoder open error, taskId: ${options.taskId}`)
                          rightIPCPort.reply(request, errorType.CODEC_NOT_SUPPORT)
                          break
                        }
                        ret = task.targetDecoder.decode(avpacket)
                        if (ret >= 0) {
                          task.avpacketPool.release(avpacket)
                          continue
                        }
                      }
                    }
                    else {
                      task.avpacketPool.release(avpacket)
                      task.needKeyFrame = true
                      task.leftIPCPort.request('requestKeyframe')
                      continue
                    }
                  }
                  task.avpacketPool.release(avpacket)
                  logger.error(`video decode error, taskId: ${options.taskId}, ret: ${ret}`)
                  rightIPCPort.reply(request, ret)
                  break
                }
                task.invalidDataRun = 0
                task.avpacketPool.release(avpacket)
                // WebVideoDecoder 队列中的 EncodedVideoChunk 过多会导致内存占用激增，这里控制一下
                while (task.targetDecoder instanceof WebVideoDecoder
                  && task.targetDecoder.getQueueLength() > 20
                ) {
                  await new Sleep(0)
                }
                continue
              }
              else {
                logger.error(`video decode pull avpacket error, taskId: ${options.taskId}, ret: ${avpacket}`)
                rightIPCPort.reply(request, avpacket)
                break
              }
            }
            break
          }
          logger.info(`video decoder ended, taskId: ${task.taskId}`)
          rightIPCPort.reply(request, IOError.END)
          break
        }
      }
    })

    return 0
  }

  private async openSoftwareDecoder(task: SelfTask) {
    if (task.softwareDecoder && !task.softwareDecoderOpened) {
      const parameters = task.parameters
      let threadCount = 1

      // 只有页面 crossOriginIsolated（有 SharedArrayBuffer）时 wasm 解码器才会真的开线程（decode.c 里的 wasm_pthread_support）
      // the wasm decoder only spawns threads when the page is crossOriginIsolated (wasm_pthread_support in decode.c)
      if (isWorker()) {
        let pixels = parameters.width * parameters.height
        let framerate = avQ2D(parameters.framerate)
        const heavy = parameters.codecId === AVCodecID.AV_CODEC_ID_HEVC
          || parameters.codecId === AVCodecID.AV_CODEC_ID_VVC
          || parameters.codecId === AVCodecID.AV_CODEC_ID_AV1
        if (pixels >= 1280 * 720 && pixels <= 2048 * 1080) {
          // 原来 1080p ≤30fps 的 MPEG-4/MPEG-2/H.264 只有 1 个线程（且 framerate > 60 的分支永远走不到）：
          // 在慢一点的 CPU 上单线程解码 1080p Xvid 跟不上
          // it used to give 1080p ≤30 fps MPEG-4/MPEG-2/H.264 a single thread (and the framerate > 60 branch was unreachable):
          // on a slower CPU one thread cannot decode 1080p Xvid in real time
          threadCount = heavy ? 4 : 3
          if (framerate > 60) {
            threadCount = heavy ? 6 : 4
          }
        }
        else if (pixels > 2048 * 1080 && pixels <= 3840 * 2160) {
          threadCount = 4
          if (heavy) {
            threadCount = browser.chrome ? 6 : 8
          }
        }
        else if (pixels > 3840 * 2160) {
          threadCount = 6
          if (heavy) {
            threadCount = 8
          }
        }
        else if (pixels >= 640 * 360) {
          threadCount = 2
        }
        // 留出渲染、音频和主线程的核心
        // leave cores for rendering, audio and the main thread
        threadCount = Math.max(1, Math.min(threadCount, (navigator.hardwareConcurrency || 2) - 2))
      }

      logger.debug(`open software(${task.softwareDecoder instanceof WebVideoDecoder ? 'webcodecs' : 'wasm'}) decoder`)

      let ret = await task.softwareDecoder.open(parameters, threadCount, task.wasmDecoderOptions)
      if (ret) {
        if ((task.softwareDecoder instanceof WebVideoDecoder) && task.resource) {

          logger.warn(`webcodecs software decoder open failed, ${ret}, try to fallback to wasm software decoder`)

          task.softwareDecoder.close()
          task.softwareDecoder = this.createWasmcodecDecoder(task, task.resource)
          ret = await task.softwareDecoder.open(parameters, threadCount)
          if (ret) {
            return ret
          }
          task.targetDecoder = task.softwareDecoder
        }
        else {
          return ret
        }
      }
      task.softwareDecoderOpened = true
    }
    return 0
  }

  public async reopenDecoder(
    taskId: string,
    parameters: AVCodecParametersSerialize | pointer<AVCodecParameters>,
    resource?: string | ArrayBuffer | WebAssemblyResource,
    wasmDecoderOptions?: Data
  ) {
    const task = this.tasks.get(taskId)
    if (task) {
      const codecpar = reinterpret_cast<pointer<AVCodecParameters>>(avMallocz(sizeof(AVCodecParameters)))
      if (isPointer(parameters)) {
        copyCodecParameters(codecpar, parameters)
      }
      else {
        unserializeAVCodecParameters(parameters, codecpar)
      }
      if (task.parameters) {
        freeCodecParameters(task.parameters)
      }
      task.parameters = codecpar

      if (wasmDecoderOptions) {
        task.wasmDecoderOptions = wasmDecoderOptions
      }

      if (resource) {
        resource = await compileResource(resource, true)
      }

      let softwareDecoder: WasmVideoDecoder | WebVideoDecoder

      if (task.preferWebCodecs && support.videoDecoder && await WebVideoDecoder.isSupported(codecpar, false)) {
        softwareDecoder = this.createWebCodecDecoder(task, false)
      }
      else {
        softwareDecoder = resource
          ? this.createWasmcodecDecoder(task, resource as WebAssemblyResource)
          : (support.videoDecoder ? this.createWebCodecDecoder(task, false) : null)
      }

      let hardwareDecoder: WebVideoDecoder = (support.videoDecoder && task.enableHardware)
        ? this.createWebCodecDecoder(task, true)
        : null
      return new Promise<number>(async (resolve, reject) => {
        if (task.softwareDecoder) {
          task.softwareDecoder.close()
        }
        if (task.hardwareDecoder) {
          task.hardwareDecoder.close()
        }
        task.softwareDecoder = softwareDecoder
        task.softwareDecoderOpened = false
        task.hardwareDecoder = hardwareDecoder
        task.targetDecoder = task.hardwareDecoder || task.softwareDecoder
        task.hardwareRetryCount = 0

        if (task.hardwareDecoder) {
          const ret = await task.hardwareDecoder.open(codecpar)
          if (ret) {
            logger.error(`cannot reopen hardware decoder, ${ret}, taskId: ${task.taskId}`)
            task.hardwareDecoder.close()
            task.hardwareDecoder = null
            task.targetDecoder = task.softwareDecoder
          }
          else {
            logger.debug(`reopen video hardware decoder, taskId: ${task.taskId}`)
          }
        }

        if (resource) {
          task.resource = resource as WebAssemblyResource
        }

        if (task.targetDecoder === task.softwareDecoder) {
          const ret = await this.openSoftwareDecoder(task)
          if (ret) {
            logger.error(`reopen video software decoder failed, error: ${ret}`)
            if (!task.hardwareDecoder) {
              resolve(errorType.CODEC_NOT_SUPPORT)
              return
            }
          }
          else {
            logger.debug(`reopen video soft decoder, taskId: ${task.taskId}`)
          }
        }
        resolve(0)
      })
    }
    logger.fatal('task not found')
  }

  public async open(taskId: string, parameters: AVCodecParametersSerialize | pointer<AVCodecParameters>, wasmDecoderOptions: Data = {}) {
    const task = this.tasks.get(taskId)
    if (task) {
      task.wasmDecoderOptions = wasmDecoderOptions

      const codecpar = reinterpret_cast<pointer<AVCodecParameters>>(avMallocz(sizeof(AVCodecParameters)))
      if (isPointer(parameters)) {
        copyCodecParameters(codecpar, parameters)
      }
      else {
        unserializeAVCodecParameters(parameters, codecpar)
      }
      if (task.parameters) {
        freeCodecParameters(task.parameters)
      }
      task.parameters = codecpar

      if (task.preferWebCodecs
        && support.videoDecoder
        && await WebVideoDecoder.isSupported(codecpar, false)
        && task.softwareDecoder instanceof WasmVideoDecoder
      ) {
        task.softwareDecoder.close()
        const softwareDecoder = this.createWebCodecDecoder(task, false)
        if (task.softwareDecoder === task.targetDecoder) {
          task.targetDecoder = softwareDecoder
        }
        task.softwareDecoder = softwareDecoder
      }

      return new Promise<number>(async (resolve, reject) => {
        if (task.hardwareDecoder) {
          logger.debug('open hardware decoder')
          const ret = await task.hardwareDecoder.open(codecpar)
          if (ret) {
            logger.warn(`cannot open hardware decoder, ${ret}, try to open software decoder`)
            task.hardwareDecoder.close()
            task.hardwareDecoder = null
            task.targetDecoder = task.softwareDecoder
          }
        }

        if (task.targetDecoder === task.softwareDecoder) {
          const ret = await this.openSoftwareDecoder(task)
          if (ret) {
            logger.error(`open video software decoder failed, error: ${ret}`)
            if (!task.hardwareDecoder) {
              resolve(errorType.CODEC_NOT_SUPPORT)
              return
            }
          }
        }
        resolve(0)
      })
    }
    logger.fatal('task not found')
  }

  public async setPlayRate(taskId: string, rate: double) {
    const task = this.tasks.get(taskId)
    if (task && task.softwareDecoder) {
      let discard = AVDiscard.AVDISCARD_DEFAULT
      let framerate = avQ2D(task.parameters.framerate)
      if (framerate >= 120) {
        if (rate <= 1) {
          discard = AVDiscard.AVDISCARD_DEFAULT
        }
        else if (rate < 1.5) {
          discard = AVDiscard.AVDISCARD_NONREF
        }
        else if (rate < 3) {
          // 跳过所有帧间编码帧
          discard = AVDiscard.AVDISCARD_NONREF
        }
        else {
          // 跳过所有帧间编码帧
          discard = AVDiscard.AVDISCARD_NONKEY
        }
      }
      else if (framerate >= 60) {
        if (rate < 1.5) {
          discard = AVDiscard.AVDISCARD_DEFAULT
        }
        else if (rate < 3) {
          discard = AVDiscard.AVDISCARD_NONREF
        }
        else if (rate < 8) {
          discard = AVDiscard.AVDISCARD_NONINTRA
        }
        else {
          discard = AVDiscard.AVDISCARD_NONKEY
        }
      }
      else {
        if (rate >= 8) {
          discard = AVDiscard.AVDISCARD_NONKEY
        }
        else if (rate >= 4) {
          discard = AVDiscard.AVDISCARD_NONINTRA
        }
        else {
          discard = AVDiscard.AVDISCARD_DEFAULT
        }
      }
      task.softwareDecoder.setSkipFrameDiscard(discard)
      task.appliedDiscard = discard
      task.stats.videoDecodeDiscard = discard
      if (task.playRate < rate) {
        task.discard = discard
      }
      else {
        task.discard = Math.max(task.discard, discard)
      }
      task.playRate = rate
    }
  }

  /**
   * 解码慢于实时（渲染报告的帧落后时间持续超过两帧）时跳过非参考帧（B 帧），像 mpv 的 --framedrop=decoder；
   * 赶上后保持一段时间再恢复，反复开启时保持时间加倍。自动级别最多到 NONREF：参考帧从不跳过，所以没有花屏。
   *
   * When decoding is slower than real time (the renderer reports frames more than two intervals late for a while), skip
   * non-reference frames (B-frames), like mpv's --framedrop=decoder; once caught up, keep it for a while before going back,
   * doubling that hold when it turns on again soon. The automatic level never goes past NONREF: reference frames are never
   * skipped, so there are no artifacts.
   */
  private updateAutoDiscard(task: SelfTask) {
    const now = getTimestamp()
    const fps = avQ2D(task.parameters.framerate) || task.stats.videoEncodeFramerate || 25
    const interval = 1000 / Math.min(Math.max(fps, 10), 120)
    const late = task.stats.videoRenderLate

    if (!task.autoDiscard) {
      if (late > Math.max(2 * interval, 80)) {
        if (!task.autoLateSince) {
          task.autoLateSince = now
        }
        else if (now - task.autoLateSince >= AUTO_DISCARD_ENTER) {
          task.autoDiscard = true
          task.autoOkSince = 0
          // 关闭后很快又需要：保持时间加倍
          // needed again soon after turning off: double the hold
          task.autoHold = (task.autoOffAt && now - task.autoOffAt < 2 * task.autoHold)
            ? Math.min(task.autoHold * 2, AUTO_DISCARD_HOLD_MAX)
            : AUTO_DISCARD_HOLD_MIN
          task.stats.videoAutoDiscardCount++
          logger.info(`video decoder behind (${late}ms late), skipping non-reference frames, hold ${task.autoHold}ms, taskId: ${task.taskId}`)
        }
      }
      else {
        task.autoLateSince = 0
      }
    }
    else {
      if (late < interval) {
        if (!task.autoOkSince) {
          task.autoOkSince = now
        }
        else if (now - task.autoOkSince >= task.autoHold) {
          task.autoDiscard = false
          task.autoLateSince = 0
          task.autoOffAt = now
          logger.info(`video decoder caught up, decoding every frame again, taskId: ${task.taskId}`)
        }
      }
      else {
        task.autoOkSince = 0
      }
    }

    // 取播放速率、自动丢帧和 seek 前跳帧三者中最高的级别
    // the highest of the play rate level, the automatic one and the skipping before the seek target
    const discard = Math.max(
      task.discard,
      task.autoDiscard || task.seekSkipping ? AVDiscard.AVDISCARD_NONREF : AVDiscard.AVDISCARD_DEFAULT
    ) as AVDiscard
    if (discard !== task.appliedDiscard) {
      task.softwareDecoder.setSkipFrameDiscard(discard)
      task.appliedDiscard = discard
      task.stats.videoDecodeDiscard = discard
    }
  }

  public async setNextDiscard(taskId: string) {
    const task = this.tasks.get(taskId)
    if (task && task.softwareDecoder) {
      if (task.discard < AVDiscard.AVDISCARD_NONKEY) {
        task.discard += 8
        task.softwareDecoder.setSkipFrameDiscard(task.discard)

        logger.info(`set next discard, taskId: ${task.taskId}, discard: ${task.discard}`)
      }
    }
  }

  public async setPrevDiscard(taskId: string) {
    const task = this.tasks.get(taskId)
    if (task && task.softwareDecoder) {
      if (task.discard > AVDiscard.AVDISCARD_DEFAULT) {
        task.discard -= 8
        task.softwareDecoder.setSkipFrameDiscard(task.discard)

        logger.info(`set prev discard, taskId: ${task.taskId}, discard: ${task.discard}`)
      }
    }
  }

  /**
   * after a seek every frame from the keyframe to the seek target is decoded and then dropped by the render,
   * the non-reference ones are not needed to decode the frame at the target, skip them as mpv's hr-seek-framedrop does
   */
  private skipBeforeSeekTimestamp(task: SelfTask, avpacket: pointer<AVPacketRef>) {
    const timestamp = avRescaleQ2(
      avpacket.pts !== NOPTS_VALUE_BIGINT ? avpacket.pts : avpacket.dts,
      addressof(avpacket.timeBase),
      AV_MILLI_TIME_BASE_Q
    )
    // a margin for the rounding to milliseconds: the frame at the target is always decoded
    if (timestamp < task.seekTimestamp - 2n) {
      // updateAutoDiscard applies it, with the play rate and the automatic level
      task.seekSkipping = true
    }
    else {
      this.stopSkipBeforeSeekTimestamp(task)
    }
  }

  private stopSkipBeforeSeekTimestamp(task: SelfTask) {
    task.seekSkipping = false
    task.seekTimestamp = NOPTS_VALUE_BIGINT
  }

  public async resetTask(taskId: string, seekTimestamp: int64 = NOPTS_VALUE_BIGINT) {
    const task = this.tasks.get(taskId)
    if (task) {
      this.stopSkipBeforeSeekTimestamp(task)
      task.seekTimestamp = seekTimestamp
      if (task.targetDecoder === task.softwareDecoder) {
        await task.targetDecoder.flush()
      }
      // webcodec flush 有可能会卡主，这里重新创建解码器
      else if (task.targetDecoder === task.hardwareDecoder) {
        task.hardwareDecoder.close()
        task.hardwareDecoder = this.createWebCodecDecoder(task)
        const ret = await task.hardwareDecoder.open(task.parameters)
        if (ret) {
          logger.fatal('reopen hardware decoder failed')
        }
        task.targetDecoder = task.hardwareDecoder
      }
      array.each(task.frameCaches, (frame) => {
        if (isPointer(frame)) {
          task.avframePool.release(frame)
        }
        else {
          frame.close()
          if (isAlphaVideoFrame(frame)) {
            frame.alpha.close()
          }
        }
      })
      task.frameCaches.length = 0
      task.needKeyFrame = true
      task.invalidDataRun = 0
      task.inputEnd = false
      task.lastDecodeTimestamp = getTimestamp()
      task.autoLateSince = 0
      task.autoOkSince = 0
      task.stats.videoRenderLate = 0

      logger.info(`reset video decoder, taskId: ${task.taskId}`)
    }
  }

  public async registerTask(options: VideoDecodeTaskOptions): Promise<number> {
    if (this.tasks.has(options.taskId)) {
      return errorType.INVALID_OPERATE
    }
    return this.createTask(options)
  }

  public async unregisterTask(taskId: string): Promise<void> {
    const task = this.tasks.get(taskId)
    if (task) {
      task.rightPort.close()
      task.leftPort.close()
      if (task.softwareDecoder) {
        task.softwareDecoder.close()
      }
      if (task.hardwareDecoder) {
        task.hardwareDecoder.close()
      }
      task.frameCaches.forEach((frame) => {
        if (isPointer(frame)) {
          task.avframePool.release(frame)
        }
        else {
          frame.close()
          if (isAlphaVideoFrame(frame)) {
            frame.alpha.close()
          }
        }
      })
      if (task.parameters) {
        freeCodecParameters(task.parameters)
      }
      this.tasks.delete(taskId)
      logger.debug(`unregisterTask task, taskId: ${taskId}`)
    }
  }

  public async getTasksInfo() {
    const info: VideoDecodeTaskInfo[] = []
    this.tasks.forEach((task) => {
      info.push({
        codecId: task.parameters.codecId,
        width: task.parameters.width,
        height: task.parameters.height,
        framerate: avQ2D(task.parameters.framerate),
        hardware: task.targetDecoder === task.hardwareDecoder
      })
    })
    return info
  }
}
