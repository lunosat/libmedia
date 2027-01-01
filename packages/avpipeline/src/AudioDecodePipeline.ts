/*
 * libmedia AudioDecodePipeline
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
  avMallocz,
  copyCodecParameters,
  freeCodecParameters,
  errorType,
  audioData2AVFrame,
  AVCodecParameters,
  type AVPacketPool,
  type AVPacketRef,
  AVPacketPoolImpl,
  AVFramePoolImpl,
  AVCodecID,
  copyAVFrameProps,
  getAudioBuffer,
  sample
} from '@libmedia/avutil'

import {
  memcpy,
  isPointer,
  type WebAssemblyResource,
  type Mutex,
  type List
} from '@libmedia/cheap'

import {
  is,
  array,
  logger,
  getTimestamp
} from '@libmedia/common'

import {
  IOError
} from '@libmedia/common/io'

import {
  WebAudioDecoder,
  WasmAudioDecoder
} from '@libmedia/avcodec'

/**
 * Frames shorter than this are merged (TrueHD and MLP decode 40 samples per access unit, about 1100 frames/s
 * at 44.1 kHz). The renderer pulls one frame per request and the decoder one packet per frame, each a message
 * round trip between workers: in series, ~64 of them per 58 ms output buffer, which played TrueHD at ~0.84x.
 */
const SHORT_FRAME_SAMPLES = 256
/**
 * Short frames are merged up to at least this many samples.
 */
const MERGED_FRAME_SAMPLES = 1024

import type { TaskOptions } from './Pipeline'
import Pipeline from './Pipeline'
import type { Data } from '@libmedia/common'

export interface AudioDecodeTaskOptions extends TaskOptions {
  resource: ArrayBuffer | WebAssemblyResource
  avpacketList: pointer<List<pointer<AVPacketRef>>>
  avpacketListMutex: pointer<Mutex>
  avframeList: pointer<List<pointer<AVFrameRef>>>
  avframeListMutex: pointer<Mutex>
}

type SelfTask = Omit<AudioDecodeTaskOptions, 'resource'> & {
  resource: WebAssemblyResource
  decoder: WasmAudioDecoder | WebAudioDecoder
  frameCaches: pointer<AVFrameRef>[]
  inputEnd: boolean
  parameters: pointer<AVCodecParameters>

  lastDecodeTimestamp: number

  avframePool: AVFramePoolImpl
  avpacketPool: AVPacketPool

  wasmDecoderOptions?: Data

  pending?: Promise<void>
  pendingResolve?: () => void

  /**
   * packets pulled in a batch and not decoded yet
   */
  packetQueue: pointer<AVPacketRef>[]
  /**
   * pull packets in batches: codecs of very short packets (TrueHD, MLP), where one message round trip to the
   * demuxer per packet cannot keep up
   */
  batchPull: boolean
  /**
   * the stream the decoder was reopened from: its packets still on the way (or in packetQueue) are not for the
   * new decoder
   */
  droppedStreamIndex: int32
}

/**
 * Packets per batch pull (about 58 ms of TrueHD).
 */
const BATCH_PULL_PACKETS = 64

export default class AudioDecodePipeline extends Pipeline {

  declare tasks: Map<string, SelfTask>

  constructor() {
    super()
  }

  private createWebcodecDecoder(task: SelfTask) {
    return new WebAudioDecoder({
      onError: (error) => {
        logger.error(`audio decode error, taskId: ${task.taskId}, error: ${error}`)
      },
      onReceiveAudioData(audioData) {
        const avframe = audioData2AVFrame(audioData, task.avframePool.alloc())
        task.frameCaches.push(avframe)
        task.stats.audioFrameDecodeCount++
        task.stats.audioFrameDecodeIntervalMax = Math.max(
          getTimestamp() - task.lastDecodeTimestamp,
          task.stats.audioFrameDecodeIntervalMax
        )
        audioData.close()
      }
    })
  }

  private createWasmcodecDecoder(task: SelfTask, resource: WebAssemblyResource) {
    return new WasmAudioDecoder({
      resource: resource,
      onReceiveAVFrame(avframe) {
        task.frameCaches.push(reinterpret_cast<pointer<AVFrameRef>>(avframe))
        task.stats.audioFrameDecodeCount++
        task.stats.audioFrameDecodeIntervalMax = Math.max(
          getTimestamp() - task.lastDecodeTimestamp,
          task.stats.audioFrameDecodeIntervalMax
        )
      },
      avframePool: task.avframePool
    })
  }

  private async pullAVPacketInternal(task: SelfTask, leftIPCPort: IPCPort) {
    if (task.packetQueue.length) {
      return task.packetQueue.shift()
    }
    if (task.batchPull) {
      const result = await leftIPCPort.request<pointer<AVPacketRef> | AVPacketSerialize | (pointer<AVPacketRef> | AVPacketSerialize)[]>(
        'pullBatch',
        { max: BATCH_PULL_PACKETS }
      )
      if (is.array(result)) {
        for (let i = 0; i < result.length; i++) {
          const item = result[i]
          if (is.number(item) || isPointer(item)) {
            task.packetQueue.push(item as pointer<AVPacketRef>)
          }
          else {
            const avpacket = task.avpacketPool.alloc()
            unserializeAVPacket(item as AVPacketSerialize, avpacket)
            task.packetQueue.push(avpacket)
          }
        }
        return task.packetQueue.shift()
      }
      if (is.number(result) || isPointer(result)) {
        return result as pointer<AVPacketRef>
      }
      const avpacket = task.avpacketPool.alloc()
      unserializeAVPacket(result as AVPacketSerialize, avpacket)
      return avpacket
    }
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

  /**
   * The next decoded frame: from the cache, or decoding packets until one comes out. Otherwise IOError.END or
   * the error from the demuxer.
   */
  private async receiveFrame(task: SelfTask, leftIPCPort: IPCPort): Promise<pointer<AVFrameRef> | int32> {
    const frameCaches = task.frameCaches
    if (frameCaches.length) {
      return frameCaches.shift()
    }
    while (!task.inputEnd) {
      if (frameCaches.length) {
        return frameCaches.shift()
      }
      if (task.pending) {
        await task.pending
      }
      task.lastDecodeTimestamp = getTimestamp()
      const avpacket = await this.pullAVPacketInternal(task, leftIPCPort)
      if (avpacket === IOError.END) {
        await task.decoder.flush()
        task.inputEnd = true
        if (frameCaches.length) {
          return frameCaches.shift()
        }
        logger.info(`audio decoder ended, taskId: ${task.taskId}`)
        return IOError.END
      }
      else if (avpacket > 0) {
        if (task.pending) {
          // the decoder is being changed and this packet was already on the way
          await task.pending
        }
        if ((avpacket as pointer<AVPacketRef>).streamIndex === task.droppedStreamIndex) {
          task.avpacketPool.release(avpacket)
          continue
        }
        const ret = task.decoder.decode(avpacket)
        task.avpacketPool.release(avpacket)
        if (ret < 0) {
          task.stats.audioDecodeErrorPacketCount++
          logger.error(`audio decode error, taskId: ${task.taskId}, ret: ${ret}`)
        }
      }
      else {
        logger.error(`audio decode pull avpacket error, taskId: ${task.taskId}, ret: ${avpacket}`)
        return reinterpret_cast<int32>(avpacket)
      }
    }
    return frameCaches.length ? frameCaches.shift() : IOError.END
  }

  private async mergeShortFrames(task: SelfTask, leftIPCPort: IPCPort, first: pointer<AVFrameRef>) {
    const frames: pointer<AVFrameRef>[] = [first]
    let nbSamples = first.nbSamples
    while (nbSamples < MERGED_FRAME_SAMPLES && (task.frameCaches.length || !task.inputEnd)) {
      const next = await this.receiveFrame(task, leftIPCPort)
      if (next <= 0) {
        break
      }
      const frame = next as pointer<AVFrameRef>
      if (frame.format !== first.format
        || frame.sampleRate !== first.sampleRate
        || frame.chLayout.nbChannels !== first.chLayout.nbChannels
        || frame.nbSamples >= SHORT_FRAME_SAMPLES
      ) {
        // a change of format goes out on its own, in the next pull
        task.frameCaches.unshift(frame)
        break
      }
      frames.push(frame)
      nbSamples += frame.nbSamples
    }
    if (frames.length === 1) {
      return first
    }

    const merged = task.avframePool.alloc()
    copyAVFrameProps(merged, first)
    merged.format = first.format
    merged.chLayout = first.chLayout
    merged.nbSamples = nbSamples
    let duration = 0n
    for (let i = 0; i < frames.length; i++) {
      duration += frames[i].duration
    }
    merged.duration = duration
    if (getAudioBuffer(merged) < 0) {
      task.avframePool.release(merged)
      // keep them as they were
      for (let i = frames.length - 1; i > 0; i--) {
        task.frameCaches.unshift(frames[i])
      }
      return first
    }
    const planar = sample.sampleFormatIsPlanar(first.format)
    const channels = first.chLayout.nbChannels
    const unit = planar ? sample.getBytesPerSample(first.format) : sample.getBytesPerSample(first.format) * channels
    const planes = planar ? channels : 1
    let offset = 0
    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i]
      for (let p = 0; p < planes; p++) {
        memcpy(
          reinterpret_cast<pointer<uint8>>(merged.extendedData[p] + offset * unit),
          frame.extendedData[p],
          reinterpret_cast<size>(frame.nbSamples * unit)
        )
      }
      offset += frame.nbSamples
      task.avframePool.release(frame)
    }
    return merged
  }

  private async createTask(options: AudioDecodeTaskOptions): Promise<number> {

    assert(options.leftPort)
    assert(options.rightPort)

    const leftIPCPort = new IPCPort(options.leftPort)
    const rightIPCPort = new IPCPort(options.rightPort)
    const frameCaches: pointer<AVFrameRef>[] = []

    const avframePool = new AVFramePoolImpl(accessof(options.avframeList), options.avframeListMutex)

    const task: SelfTask = {
      ...options,
      resource: await compileResource(options.resource),
      frameCaches,
      packetQueue: [],
      batchPull: false,
      droppedStreamIndex: -1,
      inputEnd: false,
      decoder: null,
      parameters: nullptr,
      lastDecodeTimestamp: 0,

      avframePool,
      avpacketPool: new AVPacketPoolImpl(accessof(options.avpacketList), options.avpacketListMutex)
    }

    if (task.resource) {
      task.decoder = this.createWasmcodecDecoder(task, task.resource)
    }
    else {
      task.decoder = this.createWebcodecDecoder(task)
    }

    this.tasks.set(options.taskId, task)

    rightIPCPort.on(REQUEST, async (request: RpcMessage) => {
      switch (request.method) {
        case 'pull': {
          const frame = await this.receiveFrame(task, leftIPCPort)
          if (frame > 0 && (frame as pointer<AVFrameRef>).nbSamples < SHORT_FRAME_SAMPLES) {
            rightIPCPort.reply(request, await this.mergeShortFrames(task, leftIPCPort, frame as pointer<AVFrameRef>))
          }
          else {
            rightIPCPort.reply(request, frame)
          }
          break
        }
      }
    })

    return 0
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
      task.batchPull = codecpar.codecId === AVCodecID.AV_CODEC_ID_TRUEHD || codecpar.codecId === AVCodecID.AV_CODEC_ID_MLP
      return new Promise<number>(async (resolve, reject) => {
        const ret = await task.decoder.open(codecpar, task.wasmDecoderOptions)
        if (ret) {
          logger.error(`open audio decoder failed, error: ${ret}`)
          resolve(errorType.CODEC_NOT_SUPPORT)
          return
        }
        resolve(0)
      })
    }
    logger.fatal('task not found')
  }

  public async beforeReopenDecoder(taskId: string) {
    const task = this.tasks.get(taskId)
    if (task) {
      task.pending = new Promise<void>((resolve) => {
        task.pendingResolve = resolve
      })
    }
    else {
      logger.fatal('task not found')
    }
  }

  public async reopenDecoder(
    taskId: string,
    parameters: AVCodecParametersSerialize | pointer<AVCodecParameters>,
    resource?: string | ArrayBuffer | WebAssemblyResource,
    wasmDecoderOptions?: Data,
    oldStreamIndex: int32 = -1
  ) {
    const task = this.tasks.get(taskId)
    if (task) {
      if (wasmDecoderOptions) {
        task.wasmDecoderOptions = wasmDecoderOptions
      }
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
      task.batchPull = codecpar.codecId === AVCodecID.AV_CODEC_ID_TRUEHD || codecpar.codecId === AVCodecID.AV_CODEC_ID_MLP
      let decoder: WasmAudioDecoder | WebAudioDecoder
      if (resource) {
        resource = await compileResource(resource)
        decoder = this.createWasmcodecDecoder(task, resource)
      }
      else {
        decoder = this.createWebcodecDecoder(task)
      }
      return new Promise<number>(async (resolve, reject) => {
        const ret = await decoder.open(codecpar)
        if (ret) {
          logger.error(`reopen audio decoder failed, error: ${ret}`)
          resolve(errorType.CODEC_NOT_SUPPORT)
          if (task.pendingResolve) {
            task.pendingResolve()
            task.pending = null
          }
          return
        }
        if (resource) {
          task.resource = resource as WebAssemblyResource
        }
        task.decoder.close()
        task.decoder = decoder
        task.droppedStreamIndex = oldStreamIndex
        task.inputEnd = false

        logger.debug(`reopen audio decoder, taskId: ${task.taskId}`)
        resolve(0)
        if (task.pendingResolve) {
          task.pendingResolve()
          task.pending = null
        }
      })
    }
    logger.fatal('task not found')
  }

  public async resetTask(taskId: string) {
    const task = this.tasks.get(taskId)
    if (task) {
      if (task.decoder) {
        await task.decoder.flush()
      }
      array.each(task.frameCaches, (frame) => {
        task.avframePool.release(frame)
      })
      task.frameCaches.length = 0
      array.each(task.packetQueue, (avpacket) => {
        task.avpacketPool.release(avpacket)
      })
      task.packetQueue.length = 0
      task.inputEnd = false
      task.lastDecodeTimestamp = getTimestamp()

      logger.info(`reset audio decoder, taskId: ${task.taskId}`)
    }
  }

  public async registerTask(options: AudioDecodeTaskOptions): Promise<number> {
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
      task.decoder.close()
      task.frameCaches.forEach((frame) => {
        task.avframePool.release(frame)
      })
      task.packetQueue.forEach((avpacket) => {
        task.avpacketPool.release(avpacket)
      })
      if (task.parameters) {
        freeCodecParameters(task.parameters)
      }
      this.tasks.delete(taskId)
      logger.debug(`unregisterTask task, taskId: ${taskId}`)
    }
  }
}
