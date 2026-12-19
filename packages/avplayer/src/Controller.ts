/*
 * libmedia AVPlayer Controller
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

import createMessageChannel from './function/createMessageChannel'

import {
  IPCPort,
  NOTIFY,
  REQUEST,
  type RpcMessage
} from '@libmedia/common/network'

import {
  type AVCodecID,
  AVMediaType
} from '@libmedia/avutil'

import {
  type WebAssemblyResource
} from '@libmedia/cheap'

export interface ControllerObserver {
  onVideoEnded: () => void
  onAudioEnded: () => void
  onCanvasUpdated: () => void
  onFirstVideoRendered: () => void
  onFirstVideoRenderedAfterUpdateCanvas: () => void
  onTimeUpdate: (pts: int64) => void
  onMSESeek: (time: number) => void
  onGetDecoderResource: (mediaType: AVMediaType, codecId: AVCodecID) => Promise<WebAssemblyResource | string | ArrayBuffer>
  isPictureInPicture: () => boolean
  isMediaStreamMode: () => boolean
  onError: (error: Error) => void
}

export default class Controller {
  private videoRenderControlChannel: MessageChannel
  private audioRenderControlChannel: MessageChannel
  private muxerControlChannel: MessageChannel
  private demuxerControlChannel: MessageChannel

  private videoRenderControlIPCPort: IPCPort
  private audioRenderControlIPCPort: IPCPort
  private muxerControlIPCPort: IPCPort
  private demuxerControlIPCPort: IPCPort
  // control ports of other demux tasks of the same player (external audio)
  private extraDemuxerControlChannels: { channel: MessageChannel, ipcPort: IPCPort }[] = []
  private enableWorker: boolean

  private observer: ControllerObserver

  private visibilityHidden: boolean
  private onVisibilityChange: (event: any) => void
  private timeUpdateListenType: AVMediaType
  private enableAudioVideoSync: boolean

  // 精确音频时钟（扬声器处正在播放的媒体时间，毫秒；不可用时为 NaN），每 200ms 同步给视频渲染
  // precise audio clock (media time at the speakers, ms; NaN when unavailable), sent to the video renderer every 200 ms
  private preciseAudioClock: () => number
  private preciseSyncTimer: ReturnType<typeof setInterval>

  constructor(observer: ControllerObserver, enableWorker: boolean) {
    this.observer = observer
    this.enableWorker = enableWorker
    this.videoRenderControlChannel = createMessageChannel(enableWorker)
    this.audioRenderControlChannel = createMessageChannel(enableWorker)
    this.muxerControlChannel = createMessageChannel(enableWorker)
    this.demuxerControlChannel = createMessageChannel(enableWorker)

    this.videoRenderControlIPCPort = new IPCPort(this.videoRenderControlChannel.port2)
    this.audioRenderControlIPCPort = new IPCPort(this.audioRenderControlChannel.port2)
    this.muxerControlIPCPort = new IPCPort(this.muxerControlChannel.port2)
    this.demuxerControlIPCPort = new IPCPort(this.demuxerControlChannel.port2)
    this.enableAudioVideoSync = true

    this.videoRenderControlIPCPort.on(NOTIFY, (request: RpcMessage) => {
      switch (request.method) {
        case 'ended':
          this.observer.onVideoEnded()
          break
        case 'updateCanvas':
          this.observer.onCanvasUpdated()
          break
        case 'firstRendered':
          this.observer.onFirstVideoRendered()
          break
        case 'firstRenderedAfterUpdateCanvas':
          this.observer.onFirstVideoRenderedAfterUpdateCanvas()
          break
        case 'syncPts':
          if (this.timeUpdateListenType === AVMediaType.AVMEDIA_TYPE_VIDEO) {
            this.observer.onTimeUpdate(request.params.pts)
          }
          break
      }
    })

    this.audioRenderControlIPCPort.on(NOTIFY, (request: RpcMessage) => {
      switch (request.method) {
        case 'syncPts':
          // the audio pipeline's value is an estimate (pts minus a guessed latency, without the output latency); when the
          // precise clock is running the renderer follows that one instead
          if (this.enableAudioVideoSync && !this.hasPreciseAudioClock()) {
            this.videoRenderControlIPCPort.notify('syncPts', request.params)
          }
          if (this.timeUpdateListenType === AVMediaType.AVMEDIA_TYPE_AUDIO) {
            this.observer.onTimeUpdate(request.params.pts)
          }
          break
        case 'ended':
          this.observer.onAudioEnded()
          this.timeUpdateListenType = AVMediaType.AVMEDIA_TYPE_VIDEO
          break
      }
    })

    this.muxerControlIPCPort.on(NOTIFY, (request: RpcMessage) => {
      switch (request.method) {
        case 'seek':
          this.observer.onMSESeek(request.params.time)
          break
      }
    })

    this.listenDemuxerControl(this.demuxerControlIPCPort)

    this.onVisibilityChange = (event: any) => {
      this.visibilityHidden = document.visibilityState === 'hidden' && !this.observer.isPictureInPicture()
      if (!observer.isMediaStreamMode()) {
        this.videoRenderControlIPCPort.notify('skipRender', {
          skipRender: this.visibilityHidden
        })
      }
      this.muxerControlIPCPort.notify('visibilitychange', {
        visibilityHidden: this.visibilityHidden
      })
    }
    this.visibilityHidden = document.visibilityState === 'hidden' && !this.observer.isPictureInPicture()
    document.addEventListener('visibilitychange', this.onVisibilityChange)
    this.muxerControlIPCPort.notify('visibilitychange', {
      visibilityHidden: this.visibilityHidden
    })
  }

  public getVideoRenderControlPort() {
    return this.videoRenderControlChannel.port1
  }

  public getAudioRenderControlPort() {
    return this.audioRenderControlChannel.port1
  }

  public getMuxerControlPort() {
    return this.muxerControlChannel.port1
  }

  public getDemuxerControlPort() {
    return this.demuxerControlChannel.port1
  }

  private listenDemuxerControl(ipcPort: IPCPort) {
    ipcPort.on(REQUEST, async (request: RpcMessage) => {
      switch (request.method) {
        case 'getDecoderResource':
          ipcPort.reply(
            request,
            await this.observer.onGetDecoderResource(request.params.mediaType, request.params.codecId)
          )
          break
      }
    })
    ipcPort.on(NOTIFY, async (request: RpcMessage) => {
      switch (request.method) {
        case 'demuxError':
          this.observer.onError(new Error(`demux error, code: ${request.params.code}`))
          break
      }
    })
  }

  /**
   * A control port for another demux task of the same player (a second source, such as an external audio file):
   * decoder resources for its stream analysis and its demux errors. Released by destroyDemuxerControlPort or destroy.
   */
  public createDemuxerControlPort() {
    const channel = createMessageChannel(this.enableWorker)
    const ipcPort = new IPCPort(channel.port2)
    this.listenDemuxerControl(ipcPort)
    this.extraDemuxerControlChannels.push({ channel, ipcPort })
    return channel.port1
  }

  public destroyDemuxerControlPort(port: MessagePort) {
    const index = this.extraDemuxerControlChannels.findIndex((item) => item.channel.port1 === port)
    if (index >= 0) {
      this.extraDemuxerControlChannels[index].ipcPort.destroy()
      this.extraDemuxerControlChannels.splice(index, 1)
    }
  }

  public setTimeUpdateListenType(type: AVMediaType) {
    this.timeUpdateListenType = type
  }

  public setEnableAudioVideoSync(enable: boolean) {
    this.enableAudioVideoSync = enable
  }

  private hasPreciseAudioClock() {
    if (!this.preciseAudioClock) {
      return false
    }
    const time = this.preciseAudioClock()
    return time === time
  }

  /**
   * 让视频跟随精确的音频时钟（AVPlayer.getAudioClock），而不是音频管线每秒一次的估计
   * Make the video follow the precise audio clock (AVPlayer.getAudioClock) instead of the audio pipeline's once-a-second
   * estimate, which ignores the output latency and lets the video clock drift up to its 100 ms dead zone (measured
   * ~120–150 ms behind the audio in Firefox at 1080p).
   */
  public setPreciseAudioClock(clock: () => number) {
    this.preciseAudioClock = clock
    if (this.preciseSyncTimer) {
      clearInterval(this.preciseSyncTimer)
    }
    this.preciseSyncTimer = setInterval(() => {
      if (!this.enableAudioVideoSync) {
        return
      }
      const time = this.preciseAudioClock()
      if (time === time && time >= 0) {
        this.videoRenderControlIPCPort.notify('syncPts', {
          pts: BigInt(Math.round(time)),
          precise: true
        })
      }
    }, 200)
  }

  public destroy() {
    if (this.preciseSyncTimer) {
      clearInterval(this.preciseSyncTimer)
      this.preciseSyncTimer = null
    }
    if (this.videoRenderControlIPCPort) {
      this.videoRenderControlIPCPort.destroy()
    }
    if (this.audioRenderControlIPCPort) {
      this.audioRenderControlIPCPort.destroy()
    }
    if (this.muxerControlIPCPort) {
      this.muxerControlIPCPort.destroy()
    }
    if (this.demuxerControlIPCPort) {
      this.demuxerControlIPCPort.destroy()
    }
    this.extraDemuxerControlChannels.forEach((item) => {
      item.ipcPort.destroy()
    })
    this.extraDemuxerControlChannels.length = 0

    if (this.onVisibilityChange) {
      document.removeEventListener('visibilitychange', this.onVisibilityChange)
      this.onVisibilityChange = null
    }

    this.videoRenderControlIPCPort
      = this.audioRenderControlIPCPort
      = this.muxerControlIPCPort
      = this.videoRenderControlChannel
      = this.audioRenderControlChannel
      = this.demuxerControlChannel
      = this.muxerControlChannel = null
  }
}
