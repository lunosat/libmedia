/*
 * libmedia AudioSourceBufferNode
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

import type { AudioWorkletNodeObserver } from './audioWorklet/base/AudioWorkletNodeBase'

import {
  type Data,
  is,
  getTimestamp,
  logger,
  os
} from '@libmedia/common'

import {
  IPCPort
} from '@libmedia/common/network'

import {
  memcpyFromUint8Array,
  config as cheapConfig
} from '@libmedia/cheap'

import { getHeapU8 } from '@libmedia/cheap/internal'

import { avFree, avFreep, avMallocz, AVPCMBuffer } from '@libmedia/avutil'

const BUFFER_LENGTH = (os.windows || os.mac || os.linux) ? 20 : 30

/**
 * How much audio (s) is kept scheduled ahead of the context clock. The next buffer used to be scheduled only from
 * the onended of the previous one: with the main thread a little late every time, the start time fell behind
 * the context clock and playback ran slower than real time (about 0.85x in Firefox).
 */
const LOOKAHEAD = 0.2
/**
 * A buffer scheduled closer than this to the context clock would start late: the schedule restarts from here.
 */
const START_MARGIN = 0.02

export interface AudioSourceBufferNodeOptions extends AudioWorkletNodeOptions {
  isMainWorker?: boolean
}

interface Scheduled {
  node: AudioBufferSourceNode
  buffer: AudioBuffer
  start: number
  /**
   * seconds of the buffer already played (set on pause)
   */
  offset: number
  pts: number
}

export default class AudioSourceBufferNode {

  private context: AudioContext
  private observer: AudioWorkletNodeObserver
  private options: AudioSourceBufferNodeOptions

  private pullIPC: IPCPort

  private buffer: pointer<AVPCMBuffer>
  private bufferPts: number
  private channels: int32

  private ended: boolean
  private float32: Float32Array
  private buffered: boolean
  private pulling: boolean

  private pause: boolean

  private startTime: number

  private dest: AudioNode

  private queue: Scheduled[]

  private firstRendered: boolean

  private lastStutterTimestamp: number

  constructor(context: AudioContext, observer: AudioWorkletNodeObserver, options: AudioSourceBufferNodeOptions = {}) {
    this.context = context
    this.observer = observer
    this.options = options
    this.queue = []
  }

  public async request(method: string, params?: Data, transfer?: any[]) {
    switch (method) {
      case 'init': {
        break
      }
      case 'start': {
        const { port, channels } = params
        this.channels = channels
        this.pullIPC = new IPCPort(port)
        this.float32 = new Float32Array(getHeapU8().buffer)
        await this.begin()
        break
      }

      case 'restart': {
        if (!this.ended) {
          return
        }
        await this.begin()
        break
      }

      case 'stop': {
        this.dropQueue()
        this.freeBuffer(this.buffer)
        this.buffer = null
        this.ended = true
        this.pullIPC.destroy()
        break
      }

      case 'clear': {
        this.dropQueue()
        this.startTime = 0
        break
      }

      case 'pause': {
        this.pause = true
        this.holdQueue()
        break
      }

      case 'unpause': {
        this.pause = false
        this.resumeQueue()
        this.process()
        break
      }
    }
  }

  private async begin() {
    this.buffer = this.allocBuffer()
    this.dropQueue()
    this.startTime = 0
    this.ended = false
    this.pause = false
    this.firstRendered = false
    this.buffered = false
    this.pulling = false
    this.lastStutterTimestamp = getTimestamp()

    const ret = await this.pullInterval()
    if (ret < 0) {
      this.ended = true
      this.freeBuffer(this.buffer)
      this.buffer = null
      logger.info('audio source ended')
      this.observer.onEnded()
      return
    }
    this.buffered = true
    this.process()
  }

  private allocBuffer() {
    const buffer = reinterpret_cast<pointer<AVPCMBuffer>>(avMallocz(sizeof(AVPCMBuffer)))
    buffer.data = reinterpret_cast<pointer<pointer<uint8>>>(avMallocz(reinterpret_cast<int32>(sizeof(pointer)) * this.channels))
    const data = avMallocz(reinterpret_cast<int32>(sizeof(float)) * 128 * BUFFER_LENGTH * this.channels)
    for (let i = 0; i < this.channels; i++) {
      buffer.data[i] = reinterpret_cast<pointer<uint8>>(data + 128 * BUFFER_LENGTH * reinterpret_cast<int32>(sizeof(float)) * i)
    }
    buffer.maxnbSamples = 128 * BUFFER_LENGTH
    return buffer
  }

  private freeBuffer(buffer: pointer<AVPCMBuffer>) {
    if (!buffer) {
      return
    }
    avFreep(addressof(buffer.data[0]))
    avFreep(reinterpret_cast<pointer<pointer<void>>>(addressof(buffer.data)))
    avFree(buffer)
  }

  /**
   * Samples scheduled but not played yet: the renderer uses it for the audio clock it gives the video.
   */
  private queuedSamples() {
    const ahead = this.startTime - this.context.currentTime
    return ahead > 0 ? Math.round(ahead * this.context.sampleRate) : 0
  }

  private async pullInterval() {
    let ret = 0
    this.bufferPts = NaN
    if (this.options.isMainWorker) {
      const result: ArrayBuffer | number | { pcm: ArrayBuffer, pts: number } = await this.pullIPC.request('pullBuffer', {
        nbSamples: BUFFER_LENGTH * 128,
        withPts: true,
        queued: this.queuedSamples()
      })
      if (is.number(result)) {
        ret = result
      }
      else {
        let buffer: ArrayBuffer
        if (is.arrayBuffer(result)) {
          buffer = result
        }
        else {
          buffer = result.pcm
          this.bufferPts = result.pts
        }
        ret = 0
        memcpyFromUint8Array(this.buffer.data[0], buffer.byteLength, new Uint8Array(buffer))
      }
    }
    else {
      ret = await this.pullIPC.request<number>('pull', {
        buffer: this.buffer,
        queued: this.queuedSamples()
      })
    }
    return ret
  }

  private async pull() {
    this.buffered = false
    this.pulling = true
    const ret = await this.pullInterval()
    this.pulling = false
    if (!this.buffer) {
      // stopped meanwhile
      return
    }
    if (ret < 0) {
      this.ended = true
      if (!this.queue.length) {
        this.onAllEnded()
      }
    }
    else {
      this.buffered = true
      this.process()
    }
  }

  private onAllEnded() {
    this.freeBuffer(this.buffer)
    this.buffer = null
    logger.info('audio source ended')
    this.observer.onEnded()
  }

  private schedule(item: Scheduled, when: number) {
    const node = this.context.createBufferSource()
    node.buffer = item.buffer
    node.onended = () => {
      const index = this.queue.indexOf(item)
      if (index < 0 || item.node !== node) {
        // stopped by pause or clear
        return
      }
      this.queue.splice(index, 1)
      if (this.ended && !this.queue.length) {
        this.onAllEnded()
        return
      }
      if (!this.firstRendered) {
        this.firstRendered = true
        this.observer.onFirstRendered()
      }
      this.process()
    }
    if (this.dest) {
      node.connect(this.dest)
    }
    item.node = node
    item.start = when
    node.start(when, item.offset)
    if (this.observer.onClock && item.pts === item.pts) {
      this.observer.onClock(item.pts, when, Math.round(item.offset * this.context.sampleRate), item.buffer.length)
    }
    return when + item.buffer.duration - item.offset
  }

  private buffering() {

    if (!this.float32.length) {
      this.float32 = new Float32Array(getHeapU8().buffer)
    }

    const audioBuffer = this.context.createBuffer(this.channels, BUFFER_LENGTH * 128, this.context.sampleRate)
    for (let i = 0; i < this.channels; i++) {
      if (this.buffer.data[i]) {
        let pos = this.buffer.data[i] >>> 2
        if (audioBuffer.copyToChannel && !cheapConfig.USE_THREADS) {
          audioBuffer.copyToChannel(
            this.float32.subarray(pos, pos + BUFFER_LENGTH * 128) as Float32Array<ArrayBuffer>,
            i,
            0
          )
        }
        else {
          const audioData = audioBuffer.getChannelData(i)
          audioData.set(this.float32.subarray(pos, pos + BUFFER_LENGTH * 128), 0)
        }
      }
    }

    const now = this.context.currentTime
    if (this.startTime < now + START_MARGIN) {
      if (this.firstRendered && getTimestamp() - this.lastStutterTimestamp > 1000) {
        this.observer.onStutter()
        this.lastStutterTimestamp = getTimestamp()
      }
      this.startTime = now + START_MARGIN
    }

    const item: Scheduled = { node: null, buffer: audioBuffer, start: 0, offset: 0, pts: this.bufferPts }
    this.queue.push(item)
    this.startTime = this.schedule(item, this.startTime)
  }

  /**
   * Pause: stops what is scheduled but keeps it, so unpause plays on from the same sample.
   */
  private holdQueue() {
    const now = this.context.currentTime
    const kept: Scheduled[] = []
    for (let i = 0; i < this.queue.length; i++) {
      const item = this.queue[i]
      // a buffer not started yet keeps the offset it had
      const played = item.offset + Math.max(0, now - item.start)
      const node = item.node
      item.node = null
      node.onended = null
      try {
        node.stop()
      }
      catch (error) {}
      node.disconnect()
      if (played < item.buffer.duration) {
        item.offset = played
        kept.push(item)
      }
    }
    this.queue = kept
    this.startTime = 0
  }

  private resumeQueue() {
    if (!this.queue.length) {
      return
    }
    // each kept buffer plays on from its offset (schedule() passes it to start())
    let when = this.context.currentTime + START_MARGIN
    for (let i = 0; i < this.queue.length; i++) {
      when = this.schedule(this.queue[i], when)
    }
    this.startTime = when
  }

  private dropQueue() {
    for (let i = 0; i < this.queue.length; i++) {
      const node = this.queue[i].node
      if (node) {
        node.onended = null
        try {
          node.stop()
        }
        catch (error) {}
        node.disconnect()
      }
    }
    this.queue = []
  }

  public connect(dest: AudioNode) {
    this.dest = dest
    for (let i = 0; i < this.queue.length; i++) {
      if (this.queue[i].node) {
        this.queue[i].node.connect(dest)
      }
    }
  }

  public disconnect() {
    for (let i = 0; i < this.queue.length; i++) {
      if (this.queue[i].node) {
        this.queue[i].node.disconnect()
      }
    }
    this.dest = null
  }

  private process() {
    while (this.buffer
      && !this.pause
      && this.buffered
      && !this.pulling
      && this.startTime - this.context.currentTime < LOOKAHEAD
    ) {
      this.buffering()
      this.pull()
    }
  }
}
