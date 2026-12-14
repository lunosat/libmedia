/*
 * libmedia VideoRenderPipeline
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
  NOTIFY
} from '@libmedia/common/network'

import {
  errorType,
  AVFramePoolImpl,
  type AVFrameRef,
  type AVFrame,
  NOPTS_VALUE_BIGINT,
  avRescaleQ,
  avRescaleQ2,
  isHdrVideoFrame
} from '@libmedia/avutil'

import { AV_MILLI_TIME_BASE_Q, AV_TIME_BASE_Q } from '@libmedia/avutil/internal'

import {
  isPointer,
  type Mutex,
  type List
} from '@libmedia/cheap'

import {
  is,
  os,
  array,
  logger,
  bigint,
  support,
  isWorker,
  nextTick,
  browser,
  getTimestamp
} from '@libmedia/common'

import {
  MasterTimer,
  LoopTask
} from '@libmedia/common/timer'

import {
  type ImageRender,
  type RenderMode,
  type WebGPURenderOptions,
  WebGPURender,
  type WebGLRenderOptions,
  type WebGLRender,
  CanvasImageRender,
  WebGPUExternalRender,
  WebGLDefault8Render,
  WebGLDefault16Render,
  WebGPUDefault8Render,
  WebGPUDefault16Render,
  WritableStreamRender
} from '@libmedia/avrender'

import type { TaskOptions } from './Pipeline'
import Pipeline from './Pipeline'

import type { AlphaVideoFrame } from './struct/type'
import { isAlphaVideoFrame } from './util'

type WebGPURenderFactory = {
  new(canvas: HTMLCanvasElement | OffscreenCanvas, options: WebGPURenderOptions): WebGPURender,
  isSupport: (frame: pointer<AVFrame> | VideoFrame | ImageBitmap) => boolean
}
type WebGLRenderFactory = {
  new(canvas: HTMLCanvasElement | OffscreenCanvas, options: WebGLRenderOptions): WebGLRender,
  isSupport: (frame: pointer<AVFrame> | VideoFrame | ImageBitmap) => boolean
}

const WebGPURenderList: WebGPURenderFactory[] = defined(ENABLE_WEBGPU) ? [
  WebGPUDefault8Render
] : []
if (defined(ENABLE_WEBGPU) && defined(ENABLE_RENDER_16)) {
  WebGPURenderList.push(WebGPUDefault16Render)
}

const WebGLRenderList: WebGLRenderFactory[] = [
  WebGLDefault8Render
]
if (defined(ENABLE_RENDER_16)) {
  WebGLRenderList.push(WebGLDefault16Render)
}

enum AdjustStatus {
  None,
  Accelerate,
  Decelerate
}

let disableWebGPU = false

export interface VideoRenderTaskOptions extends TaskOptions {
  canvas: HTMLCanvasElement | OffscreenCanvas | WritableStream<VideoFrame>
  renderMode: RenderMode
  renderRotate: double
  flipHorizontal: boolean
  flipVertical: boolean
  viewportWidth: int32
  viewportHeight: int32
  devicePixelRatio: double
  enableWebGPU: boolean
  startPTS: int64
  avframeList: pointer<List<pointer<AVFrameRef>>>
  avframeListMutex: pointer<Mutex>
  enableJitterBuffer: boolean
  isLive: boolean
  sar: number
  enableHDR?: boolean,
  outputHDRCanvasColorSpace?: 'srgb' | 'display-p3'
}

type SelfTask = VideoRenderTaskOptions & {
  leftIPCPort: IPCPort
  controlIPCPort: IPCPort

  currentPTS: int64
  lastAdjustTimestamp: int64
  lastMasterPts: int64
  masterTimer: MasterTimer
  lastNotifyPTS: int64
  // playRate / 100 
  playRate: int64
  frontFrame: pointer<AVFrameRef> | VideoFrame | AlphaVideoFrame
  backFrame: pointer<AVFrameRef> | VideoFrame | AlphaVideoFrame
  renderFrame: pointer<AVFrameRef> | VideoFrame | AlphaVideoFrame
  renderFrameCount: int64

  loop: LoopTask
  render: ImageRender
  renderRedyed: boolean
  renderRecreateCount: number

  adjust: AdjustStatus
  adjustDiff: int64
  // 小误差（精确时钟）按每 100ms 最多 10ms 平滑修正（±10% 速度），不跳帧
  // small errors (precise clock) are slewed at most 10 ms per 100 ms (±10% speed), so no frame is skipped or repeated
  adjustFine: boolean

  firstRendered: boolean
  canvasUpdated: boolean
  renderCreating: boolean

  skipRender: boolean

  isSupport: (frame: pointer<AVFrame> | VideoFrame | ImageBitmap) => boolean

  frontBuffered: boolean
  ended: boolean

  seeking: boolean
  seekSync: () => void
  afterPullResolver: () => void
  pausing: boolean

  lastRenderTimestamp: number

  avframePool: AVFramePoolImpl

  // 上次按视频分辨率计算像素密度时的视频尺寸
  fitVideoWidth: number
  fitVideoHeight: number
}

export default class VideoRenderPipeline extends Pipeline {

  declare tasks: Map<string, SelfTask>

  constructor() {
    super()
  }

  private async createTask(options: VideoRenderTaskOptions): Promise<number> {
    const leftIPCPort = new IPCPort(options.leftPort)
    const controlIPCPort = new IPCPort(options.controlPort)

    const task: SelfTask = {
      ...options,
      leftIPCPort,
      controlIPCPort,
      render: null,
      frontFrame: null,
      backFrame: null,
      renderFrame: null,
      renderFrameCount: 0n,

      loop: null,
      renderRedyed: false,
      currentPTS: NOPTS_VALUE_BIGINT,
      adjust: AdjustStatus.None,
      adjustDiff: 0n,
      adjustFine: false,
      lastAdjustTimestamp: 0n,
      lastMasterPts: NOPTS_VALUE_BIGINT,
      masterTimer: new MasterTimer(),
      lastNotifyPTS: 0n,
      playRate: 100n,

      firstRendered: false,
      canvasUpdated: false,
      renderCreating: false,
      renderRecreateCount: 0,

      skipRender: false,

      isSupport: () => false,

      frontBuffered: false,
      ended: false,
      seeking: false,
      seekSync: null,
      afterPullResolver: null,
      pausing: false,

      lastRenderTimestamp: 0,
      fitVideoWidth: 0,
      fitVideoHeight: 0,
      avframePool: new AVFramePoolImpl(accessof(options.avframeList), options.avframeListMutex)
    }

    controlIPCPort.on(NOTIFY, async (request: RpcMessage) => {
      switch (request.method) {
        case 'syncPts': {
          const targetMaster = request.params.pts
          const currentMaster = task.masterTimer.getMasterTime()
          const diff = Math.abs(Number(targetMaster - currentMaster))
          // 精确时钟（AVPlayer.getAudioClock，每 200ms）用 20ms 死区，100ms 以内平滑修正；音频管线的估计值仍用 100ms
          // the precise clock (AVPlayer.getAudioClock, every 200 ms) gets a 20 ms dead zone and slews errors up to 100 ms;
          // the pipeline's estimate keeps the 100 ms dead zone and the faster steps
          task.adjustFine = !!request.params.precise && diff <= 100
          if (diff > (request.params.precise ? 20 : 100) && task.currentPTS > 0n) {
            if (targetMaster > currentMaster) {
              task.adjust = AdjustStatus.Accelerate
              logger.debug(`video render sync master time accelerate, targetMaster: ${targetMaster}, currentMaster: ${currentMaster}, diff: ${diff}, taskId: ${task.taskId}`)
            }
            else {
              task.adjust = AdjustStatus.Decelerate
              logger.debug(`video render sync master time decelerate, targetMaster: ${targetMaster}, currentMaster: ${currentMaster}, diff: ${diff} taskId: ${task.taskId}`)
            }
            task.adjustDiff = static_cast<int64>(diff)
          }
          break
        }
        case 'skipRender': {
          task.skipRender = request.params.skipRender
          break
        }
      }
    })

    this.tasks.set(options.taskId, task)
    return 0
  }

  private async pullFrame(task: SelfTask) {
    const frame = await task.leftIPCPort.request<pointer<AVFrameRef> | VideoFrame | { ref: VideoFrame, alpha?: VideoFrame, realColorSpace?: VideoColorSpaceInit }>('pull')
    if (is.number(frame) || isPointer(frame) || frame instanceof VideoFrame) {
      return frame as (pointer<AVFrameRef> | VideoFrame)
    }
    (frame.ref as AlphaVideoFrame).alpha = frame.alpha
    frame.ref.realColorSpace = frame.realColorSpace
    return frame.ref
  }

  private swap(task: SelfTask) {
    if (task.seeking) {
      return
    }
    if (task.backFrame) {
      if (!isPointer(task.backFrame)) {
        task.backFrame.close()
        if (isAlphaVideoFrame(task.backFrame)) {
          task.backFrame.alpha.close()
        }
      }
      else {
        task.avframePool.release(task.backFrame)
      }
    }

    task.backFrame = null
    if (task.frontBuffered) {
      task.backFrame = task.frontFrame
      task.frontFrame = null
      task.stats.videoNextTime = isPointer(task.backFrame)
        ? avRescaleQ2(
          task.backFrame.pts,
          addressof(task.backFrame.timeBase),
          AV_MILLI_TIME_BASE_Q
        )
        : avRescaleQ(
          static_cast<int64>(task.backFrame.timestamp as uint32),
          AV_TIME_BASE_Q,
          AV_MILLI_TIME_BASE_Q
        )
    }
    else {
      return false
    }
    if (task.ended || !task.loop) {
      return
    }
    task.frontBuffered = false

    this.pullFrame(task).then((frame) => {
      if (task.afterPullResolver) {
        task.afterPullResolver()
      }
      if (is.number(frame) && frame < 0) {
        task.ended = true
        task.frontFrame = null
        if (task.seekSync) {
          task.seekSync()
          task.seekSync = null
        }
        return
      }
      assert(!isPointer(frame) || frame.data[0], 'got empty video frame')
      task.frontFrame = frame
      task.frontBuffered = true
      if (task.seekSync) {
        task.seekSync()
        task.seekSync = null
        return
      }
      if (!task.backFrame) {
        this.swap(task)
      }
    })
    return true
  }

  private fakeSyncPts(task: SelfTask) {
    const pts = task.masterTimer.getMasterTime()
    if (pts - task.lastNotifyPTS >= 1000n) {
      task.lastNotifyPTS = pts
      task.stats.videoCurrentTime = pts
      task.controlIPCPort.notify('syncPts', {
        pts
      })
    }
  }

  private async createRender(task: SelfTask, frame: pointer<AVFrameRef> | VideoFrame | AlphaVideoFrame, fallback: boolean = false) {
    if (task.renderCreating) {
      return
    }

    task.renderCreating = true
    task.renderRedyed = false

    if (task.render) {
      task.render.destroy()
      task.render = null
    }

    if (typeof WritableStream === 'function' && task.canvas instanceof WritableStream) {
      task.render = new WritableStreamRender(task.canvas)
      task.isSupport = WritableStreamRender.isSupport
    }
    else {
      if (!isPointer(frame)) {
        if (defined(ENABLE_WEBGPU)
          && task.enableWebGPU
          && support.webgpu
          && !disableWebGPU
          && (
            // chrome116+ webgpu 可以导入 VideoFrame 作为纹理
            (browser.chrome || browser.newEdge) && browser.checkVersion(browser.majorVersion, '116', true)
            || browser.safari && browser.checkVersion(browser.majorVersion, '17.4', true)
            || os.ios && browser.checkVersion(os.version, '17.4', true)
            || browser.firefox && browser.checkVersion(browser.majorVersion, '129', true)
          )
          // safari 中 CanvasImageRender 不支持 hdr 渲染，直接使用 WebGPUExternalRender
          // 而 Safari 中 hdr VIdeoFrame 的 color space 错误又导致使用 WebGPUExternalRender 可以正常渲染
          // chrome 中 CanvasImageRender 支持 hdr 视频渲染，如果强行使用 WebGPUExternalRender 渲染 hdr 会导致颜色偏绿
        ) {
          // WebGPUExternalRender 性能最优
          task.render = new WebGPUExternalRender(task.canvas as OffscreenCanvas, {
            sar: task.sar,
            devicePixelRatio: task.devicePixelRatio,
            renderMode: task.renderMode,
            onRenderContextLost: () => {
              task.canvasUpdated = false
              task.renderRedyed = false
              logger.warn('render context lost')
              task.controlIPCPort.notify('updateCanvas')
            },
            enableHDR: task.enableHDR,
            outputHDRCanvasColorSpace: task.outputHDRCanvasColorSpace
          })
          task.isSupport = WebGPUExternalRender.isSupport
        }
        else {
          // CanvasImageRender 支持 hdr 视频渲染
          task.render = new CanvasImageRender(task.canvas as OffscreenCanvas, {
            sar: task.sar,
            devicePixelRatio: task.devicePixelRatio,
            renderMode: task.renderMode
          })
          task.isSupport = CanvasImageRender.isSupport
        }
      }
      else {
        // 优先使用 webgpu，webgpu 性能优于 webgl
        if (defined(ENABLE_WEBGPU)
          && task.enableWebGPU
          && support.webgpu
          && !disableWebGPU
        ) {
          array.each(WebGPURenderList, (RenderFactory) => {
            if (RenderFactory.isSupport(frame)) {
              task.render = new RenderFactory(task.canvas as OffscreenCanvas, {
                sar: task.sar,
                devicePixelRatio: task.devicePixelRatio,
                renderMode: task.renderMode,
                onRenderContextLost: () => {
                  task.canvasUpdated = false
                  task.renderRedyed = false
                  logger.warn('render context lost')
                  task.controlIPCPort.notify('updateCanvas')
                },
                enableHDR: task.enableHDR,
                outputHDRCanvasColorSpace: task.outputHDRCanvasColorSpace
              })
              task.isSupport = RenderFactory.isSupport
              return false
            }
          })
        }
        if (!task.render) {
          array.each(WebGLRenderList, (RenderFactory) => {
            if (RenderFactory.isSupport(frame)) {
              task.render = new RenderFactory(task.canvas as OffscreenCanvas, {
                sar: task.sar,
                devicePixelRatio: task.devicePixelRatio,
                renderMode: task.renderMode,
                onRenderContextLost: () => {
                  task.canvasUpdated = false
                  task.renderRedyed = false
                  logger.warn('render context lost')
                  task.controlIPCPort.notify('updateCanvas')
                }
              })
              task.isSupport = RenderFactory.isSupport
              return false
            }
          })
        }
      }
    }
    if (!task.render) {
      logger.error(`not found format ${frame.format} render`)
      task.renderCreating = false
      return
    }

    try {
      await task.render.init()
      task.render.viewport(task.viewportWidth, task.viewportHeight)
      task.render.setRotate(task.renderRotate ?? 0, false)
      task.render.enableHorizontalFlip(task.flipHorizontal ?? false)
      task.render.enableVerticalFlip(task.flipVertical ?? false)
      task.render.render(frame, (frame as AlphaVideoFrame).alpha)
      task.fitVideoWidth = 0
      this.fitPixelRatio(task)
      task.render.clear()
    }
    catch (error) {
      if (defined(ENABLE_WEBGPU)) {
        if (task.render instanceof WebGPURender && !fallback) {
          disableWebGPU = true
          task.renderCreating = false
          logger.warn('not support webgpu render, try to fallback to webgl render')
          return this.createRender(task, frame, true)
        }
        else if (fallback) {
          task.renderCreating = false
          logger.warn('canvas context lost after fallback, wait for recreate canvas')
          if (task.renderRecreateCount < 3) {
            task.renderRecreateCount++
            task.controlIPCPort.notify('updateCanvas')
            return
          }
          throw error
        }
      }
      else {
        throw error
      }
    }
    task.renderRedyed = true
    task.renderCreating = false
    task.renderRecreateCount = 0
  }

  public async play(taskId: string) {
    const task = this.tasks.get(taskId)
    if (task) {
      if (task.loop) {
        logger.fatal('task has already call play')
      }

      if (!(isPointer(task.backFrame) || is.object(task.backFrame))) {
        task.backFrame = await this.pullFrame(task)
      }

      if (is.number(task.backFrame) && task.backFrame < 0) {
        task.backFrame = nullptr
        logger.info(`video render ended, taskId: ${task.taskId}`)
        task.controlIPCPort.notify('ended')
        return
      }

      if (!(isPointer(task.frontFrame) || is.object(task.frontFrame))) {
        task.frontFrame = await this.pullFrame(task)
      }

      task.frontBuffered = true
      task.ended = false

      if (is.number(task.frontFrame) && task.frontFrame < 0) {
        task.ended = true
        task.frontBuffered = false
        task.frontFrame = nullptr
      }

      await this.createRender(task, task.backFrame)

      task.currentPTS = isPointer(task.backFrame)
        ? avRescaleQ2(
          task.backFrame.pts,
          addressof(task.backFrame.timeBase),
          AV_MILLI_TIME_BASE_Q
        )
        : avRescaleQ(
          static_cast<int64>(task.backFrame.timestamp as uint32),
          AV_TIME_BASE_Q,
          AV_MILLI_TIME_BASE_Q
        )

      logger.debug(`got first video frame, pts: ${!isPointer(task.backFrame)
        ? static_cast<int64>(task.backFrame.timestamp as uint32)
        : task.backFrame.pts
      }(${task.currentPTS}ms), taskId: ${task.taskId}`)

      task.masterTimer.setMasterTime(task.lastMasterPts === NOPTS_VALUE_BIGINT ? task.startPTS : task.lastMasterPts)
      task.lastMasterPts = NOPTS_VALUE_BIGINT
      task.stats.videoNextTime = task.currentPTS

      const inWorker = isWorker()

      const interval = (inWorker && support.shareArrayBuffer) ? 0 : 10

      task.loop = new LoopTask(() => {
        if (!task.backFrame) {
          if (!task.ended) {
            task.loop.emptyTask()
          }
          else {
            task.loop.stop()
            task.adjust = AdjustStatus.None
            logger.info(`video render ended, taskId: ${task.taskId}`)
            task.controlIPCPort.notify('ended')
          }
          return
        }

        if (!task.isSupport(task.backFrame)) {
          if (task.render) {
            if (!task.renderRedyed) {
              return
            }
            task.renderRedyed = false
            task.renderFrame = task.backFrame
            task.controlIPCPort.notify('updateCanvas')
            return
          }
          else {
            this.createRender(task, task.backFrame)
          }
        }

        const pts = isPointer(task.backFrame)
          ? avRescaleQ2(
            task.backFrame.pts,
            addressof(task.backFrame.timeBase),
            AV_MILLI_TIME_BASE_Q
          )
          : avRescaleQ(
            static_cast<int64>(task.backFrame.timestamp as uint32),
            AV_TIME_BASE_Q,
            AV_MILLI_TIME_BASE_Q
          )

        if (pts < task.currentPTS) {
          // 差值大于 5s 认为从头开始了
          if (task.currentPTS - pts > 5000n) {
            task.masterTimer.setMasterTime(pts)
          }
          else {
            logger.warn(`dropping frame with pts ${pts}, which is earlier then the last rendered frame(${task.currentPTS}), taskId: ${task.taskId}`)
            this.swap(task)
            return
          }
        }
        // 直播差值大于 4s 认为从某一处开始了
        else if ((pts - task.currentPTS > 4000n) && task.isLive) {
          task.masterTimer.setMasterTime(pts)
        }

        if (task.adjust === AdjustStatus.Accelerate) {
          if (task.adjustDiff <= 0) {
            task.adjust = AdjustStatus.None
            task.lastAdjustTimestamp = 0n
          }
          else {
            if (static_cast<int64>(getTimestamp()) - task.lastAdjustTimestamp >= 100n) {
              const add = bigint.min(task.adjustDiff, task.adjustFine ? 10n : 100n)

              task.masterTimer.setMasterTime(task.masterTimer.getMasterTime() + add)
              task.adjustDiff -= add

              logger.debug(`video render accelerate master time add: ${add}, taskId: ${task.taskId}`)

              task.lastAdjustTimestamp = static_cast<int64>(getTimestamp())
            }
          }
        }
        else if (task.adjust === AdjustStatus.Decelerate) {
          if (task.adjustDiff <= 0) {
            task.adjust = AdjustStatus.None
            task.lastAdjustTimestamp = 0n
          }
          else {
            if (static_cast<int64>(getTimestamp()) - task.lastAdjustTimestamp >= (task.adjustFine ? 100n : 300n)) {
              const sub = bigint.min(task.adjustDiff, task.adjustFine ? 10n : 50n)

              task.masterTimer.setMasterTime(task.masterTimer.getMasterTime() - sub)
              task.adjustDiff -= sub

              logger.debug(`video render decelerate master time sub: ${sub}, taskId: ${task.taskId}`)

              task.lastAdjustTimestamp = static_cast<int64>(getTimestamp())
            }
          }
        }

        if (task.enableJitterBuffer) {
          let buffer = task.stats.videoPacketQueueLength / task.stats.videoEncodeFramerate * 1000
          if (buffer <= task.stats.jitterBuffer.min) {
            this.setPlayRate(task.taskId, 1)
          }
        }

        const masterTime = task.masterTimer.getMasterTime()
        const diff = pts - masterTime

        if (diff <= 0) {
          task.stats.videoRenderLate = static_cast<int32>(-diff)
          // 只渲染已到时间的最新一帧（同 ffplay/mpv）：下一帧也已到时间时，这一帧不会在屏幕上停留，直接丢弃
          // 原来在 worker 中从不丢帧，主线程按 100ms 隔帧丢；渲染慢于帧率时（例如全屏的大画布）视频会一直落后于音频
          // draw only the newest frame that is due (as ffplay/mpv do): when the next frame is due too, this one would never
          // stay on screen, so it is dropped. It used to never drop in a worker (and every other frame past 100 ms on the
          // main thread), so a render slower than the frame rate (a big fullscreen canvas) left the video behind the audio
          let superseded = false
          if (task.frontBuffered && task.frontFrame && !is.number(task.frontFrame)) {
            superseded = this.framePts(task.frontFrame) <= masterTime
          }
          else if (!task.ended
            && task.currentPTS !== NOPTS_VALUE_BIGINT
            && pts > task.currentPTS
            && pts + (pts - task.currentPTS) <= masterTime
            && pts + 2n * (pts - task.currentPTS) > masterTime
          ) {
            // 下一帧还没解码出来，但按帧间隔它已经到时间了：等它（最多一帧间隔）再决定，而不是画一帧已经过时的画面；
            // 解码本身跟不上时（等了一帧还没有）就画手上这一帧
            // the next frame is not decoded yet but by the frame interval it is already due: wait for it (up to one frame
            // interval) and decide then, instead of drawing a stale frame; when decoding itself falls behind (still nothing
            // after a frame interval) draw the frame at hand
            task.loop.emptyTask()
            return
          }
          if (task.renderRedyed
            && !task.skipRender
            && !superseded
          ) {
            task.render.render(task.backFrame, (task.backFrame as AlphaVideoFrame).alpha)
            if ((task.render.getVideoWidth() !== task.fitVideoWidth || task.render.getVideoHeight() !== task.fitVideoHeight)
              && this.fitPixelRatio(task)
            ) {
              // 改变画布尺寸会清空画布，重画这一帧
              // resizing the canvas clears it: draw the frame again
              task.render.render(task.backFrame, (task.backFrame as AlphaVideoFrame).alpha)
            }
            task.stats.videoFrameRenderCount++
            if (task.lastRenderTimestamp) {
              task.stats.videoFrameRenderIntervalMax = Math.max(
                getTimestamp() - task.lastRenderTimestamp,
                task.stats.videoFrameRenderIntervalMax
              )
            }
            task.lastRenderTimestamp = getTimestamp()
          }
          else {
            task.stats.videoFrameDropCount++
          }
          task.stats.videoCurrentTime = pts
          task.renderFrameCount++
          if (isPointer(task.backFrame)) {
            task.stats.width = task.backFrame.width
            task.stats.height = task.backFrame.height
          }
          else {
            task.stats.width = task.backFrame.displayWidth
            task.stats.height = task.backFrame.displayHeight
          }
          if (!task.firstRendered) {
            task.controlIPCPort.notify(task.canvasUpdated ? 'firstRenderedAfterUpdateCanvas' : 'firstRendered')
            task.firstRendered = true
            task.canvasUpdated = false
          }
          task.currentPTS = pts

          if (pts - task.lastNotifyPTS >= 1000n) {
            task.lastNotifyPTS = pts
            task.controlIPCPort.notify('syncPts', {
              pts
            })
          }
          this.swap(task)
          if (task.masterTimer.getMasterTime() - pts >= 2000n) {
            task.masterTimer.setMasterTime(pts)
          }
        }
        else {
          task.stats.videoRenderLate = 0
          this.fakeSyncPts(task)
          task.loop.emptyTask()
        }
      }, 0, interval)

      task.loop.start()
    }
    else {
      logger.fatal('task not found')
    }
  }

  public async restart(taskId: string) {
    const task = this.tasks.get(taskId)
    if (task) {
      if (!task.loop) {
        logger.fatal('task has not played')
      }

      if (task.loop.isStarted()) {
        logger.fatal('task has already run')
      }

      if (!task.backFrame) {
        task.backFrame = await this.pullFrame(task)
      }
      if (!task.frontFrame) {
        task.frontFrame = await this.pullFrame(task)
      }

      task.frontBuffered = true
      task.ended = false
      task.adjust = AdjustStatus.None
      task.lastNotifyPTS = NOPTS_VALUE_BIGINT
      task.firstRendered = false
      task.pausing = false
      task.seeking = false

      if (!task.frontFrame || is.number(task.frontFrame) && task.frontFrame < 0) {
        task.frontFrame = null
        task.frontBuffered = false
        task.ended = true
      }

      if (!task.backFrame || is.number(task.backFrame) && task.backFrame < 0) {
        task.backFrame = null
        return
      }

      task.currentPTS = isPointer(task.backFrame)
        ? avRescaleQ2(
          task.backFrame.pts,
          addressof(task.backFrame.timeBase),
          AV_MILLI_TIME_BASE_Q
        )
        : avRescaleQ(
          static_cast<int64>(task.backFrame.timestamp as uint32),
          AV_TIME_BASE_Q,
          AV_MILLI_TIME_BASE_Q
        )

      task.masterTimer.setMasterTime(bigint.max(task.startPTS, task.currentPTS))

      task.loop.start()
    }
  }

  public async pause(taskId: string) {
    const task = this.tasks.get(taskId)
    if (task) {
      if (!task.loop) {
        logger.fatal('task has not played')
      }
      task.loop.stop()
      task.pausing = true
      task.lastMasterPts = task.masterTimer.getMasterTime()

      logger.info(`task paused, taskId: ${task.taskId}`)
    }
  }

  public async unpause(taskId: string) {
    const task = this.tasks.get(taskId)
    if (task) {
      if (task.seeking) {
        return
      }
      if (!task.loop) {
        logger.fatal('task has not played')
      }
      task.masterTimer.setMasterTime(task.lastMasterPts)
      task.lastMasterPts = NOPTS_VALUE_BIGINT
      if (!task.seeking) {
        task.loop.start()
      }
      task.pausing = false
      task.lastRenderTimestamp = getTimestamp()

      logger.info(`task unpaused, taskId: ${task.taskId}`)
    }
  }

  public async updateCanvas(taskId: string, canvas: HTMLCanvasElement | OffscreenCanvas) {
    const task = this.tasks.get(taskId)
    if (task) {
      task.canvas = canvas
      if (task.render) {
        task.render.destroy()
        task.render = null
      }
      task.isSupport = () => false
      task.canvasUpdated = true
      task.firstRendered = false
      task.renderRedyed = false
    }
    else {
      logger.fatal('task not found')
    }
  }

  public async enableHDRRender(taskId: string, enable: boolean) {
    const task = this.tasks.get(taskId)
    if (task) {
      if (task.render) {
        task.render.enableHDROutput(enable)
      }
      else {
        task.enableHDR = enable
      }
    }
    else {
      logger.fatal('task not found')
    }
  }

  public async setPlayRate(taskId: string, rate: double) {
    const task = this.tasks.get(taskId)
    if (task) {
      if (task.enableJitterBuffer) {
        let buffer = task.stats.videoPacketQueueLength / task.stats.videoEncodeFramerate * 1000
        if (buffer <= task.stats.jitterBuffer.min) {
          rate = 1
        }
      }
      task.masterTimer.setRate(rate)
      task.playRate = static_cast<int64>(Math.floor(rate * 100))
    }
  }

  public async setRenderMode(taskId: string, mode: RenderMode) {
    const task = this.tasks.get(taskId)
    if (task) {
      if (task.render) {
        task.renderMode = mode
        task.render.setRenderMode(mode)
        nextTick(() => {
          if (task.pausing && task.backFrame && task.render) {
            task.render.render(task.backFrame, (task.backFrame as AlphaVideoFrame).alpha)
          }
        })
      }
    }
  }

  public async setRenderRotate(taskId: string, rotate: double) {
    const task = this.tasks.get(taskId)
    if (task) {
      if (task.render) {
        task.renderRotate = rotate
        task.render.setRotate(rotate)
        nextTick(() => {
          if (task.pausing && task.backFrame && task.render) {
            task.render.render(task.backFrame, (task.backFrame as AlphaVideoFrame).alpha)
          }
        })
      }
    }
  }

  public async enableHorizontalFlip(taskId: string, enable: boolean) {
    const task = this.tasks.get(taskId)
    if (task) {
      if (task.render) {
        task.flipHorizontal = enable
        task.render.enableHorizontalFlip(enable)
        nextTick(() => {
          if (task.pausing && task.backFrame && task.render) {
            task.render.render(task.backFrame, (task.backFrame as AlphaVideoFrame).alpha)
          }
        })
      }
    }
  }

  public async enableVerticalFlip(taskId: string, enable: boolean) {
    const task = this.tasks.get(taskId)
    if (task) {
      if (task.render) {
        task.flipVertical = enable
        task.render.enableVerticalFlip(enable)
        nextTick(() => {
          if (task.pausing && task.backFrame && task.render) {
            task.render.render(task.backFrame, (task.backFrame as AlphaVideoFrame).alpha)
          }
        })
      }
    }
  }

  private framePts(frame: pointer<AVFrameRef> | VideoFrame | AlphaVideoFrame) {
    return isPointer(frame)
      ? avRescaleQ2(frame.pts, addressof(frame.timeBase), AV_MILLI_TIME_BASE_Q)
      : avRescaleQ(static_cast<int64>(frame.timestamp as uint32), AV_TIME_BASE_Q, AV_MILLI_TIME_BASE_Q)
  }

  /**
   * 画布像素不超过视频像素：全屏时 container * devicePixelRatio 可能是视频的数倍，每帧都更贵却不更清晰
   * keep the canvas no larger than the video: in fullscreen container * devicePixelRatio can be several times the video,
   * every frame costs more and looks the same (the browser scales the canvas up)
   */
  private fitPixelRatio(task: SelfTask) {
    const render = task.render
    if (!render) {
      return false
    }
    let videoWidth = render.getVideoWidth()
    let videoHeight = render.getVideoHeight()
    task.fitVideoWidth = videoWidth
    task.fitVideoHeight = videoHeight
    if (!videoWidth || !videoHeight || !task.viewportWidth || !task.viewportHeight || !task.devicePixelRatio) {
      return false
    }
    if (task.sar > 0) {
      videoWidth *= task.sar
    }
    if (Math.abs(task.renderRotate ?? 0) % 180 === 90) {
      const tmp = videoWidth
      videoWidth = videoHeight
      videoHeight = tmp
    }
    const ratio = Math.min(
      task.devicePixelRatio,
      Math.max(videoWidth / task.viewportWidth, videoHeight / task.viewportHeight, 0.25)
    )
    if (Math.abs(ratio - render.getDevicePixelRatio()) > 0.01) {
      logger.info(`video render pixel ratio ${render.getDevicePixelRatio()} -> ${ratio}, video ${videoWidth}x${videoHeight}, viewport ${task.viewportWidth}x${task.viewportHeight}, taskId: ${task.taskId}`)
      render.setDevicePixelRatio(ratio)
      return true
    }
    return false
  }

  public async resize(taskId: string, width: int32, height: int32) {
    const task = this.tasks.get(taskId)
    if (task) {
      task.viewportWidth = width
      task.viewportHeight = height
      if (task.render) {
        task.render.viewport(width, height)
        task.fitVideoWidth = 0
        this.fitPixelRatio(task)
        nextTick(() => {
          if (task.pausing && task.backFrame && task.render) {
            task.render.render(task.backFrame, (task.backFrame as AlphaVideoFrame).alpha)
          }
        })
      }
    }
  }

  public async setSkipRender(taskId: string, skip: boolean) {
    const task = this.tasks.get(taskId)
    if (task) {
      task.skipRender = skip
      task.stats.videoFrameRenderIntervalMax = 0
      task.lastRenderTimestamp = getTimestamp()
    }
  }

  public async setMasterTime(taskId: string, masterTime: int64) {
    const task = this.tasks.get(taskId)
    if (task) {
      task.masterTimer.setMasterTime(masterTime)
    }
  }

  public async beforeSeek(taskId: string) {
    const task = this.tasks.get(taskId)
    if (task) {
      // 当前正在 pull frontFrame，等待其结束
      if (!task.ended && !task.frontBuffered) {
        logger.debug(`wait current pull front frame before seek, taskId: ${task.taskId}`)
        await new Promise<void>((resolve) => {
          task.seekSync = resolve
        })
      }
      task.seeking = true
      task.loop.stop()
      if (task.backFrame) {
        if (!isPointer(task.backFrame)) {
          task.backFrame.close()
          if (isAlphaVideoFrame(task.backFrame)) {
            task.backFrame.alpha.close()
          }
        }
        else {
          task.avframePool.release(task.backFrame)
        }
      }
      if (task.frontFrame) {
        if (!isPointer(task.frontFrame)) {
          task.frontFrame.close()
          if (isAlphaVideoFrame(task.frontFrame)) {
            task.frontFrame.alpha.close()
          }
        }
        else {
          task.avframePool.release(task.frontFrame)
        }
      }

      task.frontFrame = null
      task.backFrame = null
      task.currentPTS = NOPTS_VALUE_BIGINT

      logger.debug(`before seek end, taskId: ${task.taskId}`)
    }
  }

  public async syncSeekTime(taskId: string, timestamp: int64, maxQueueLength?: number) {
    const task = this.tasks.get(taskId)
    if (task) {
      while (true) {
        // 已经调用了 unregisterTask
        if (task.afterPullResolver) {
          task.ended = true
          task.adjust = AdjustStatus.None
          task.backFrame = null
          logger.warn(`pull video frame end after unregisterTask, taskId: ${taskId}`)
          return
        }

        task.backFrame = await this.pullFrame(task)

        if (is.number(task.backFrame) && task.backFrame < 0) {
          task.ended = true
          task.adjust = AdjustStatus.None
          task.backFrame = null
          logger.warn(`pull video frame end after seek, taskId: ${taskId}`)
          return
        }

        if (timestamp < 0n) {
          logger.info(`use the first video frame because of the seek time${timestamp} < 0`)
          break
        }

        const pts = isPointer(task.backFrame)
          ? avRescaleQ2(
            task.backFrame.pts,
            addressof(task.backFrame.timeBase),
            AV_MILLI_TIME_BASE_Q
          )
          : avRescaleQ(
            static_cast<int64>(task.backFrame.timestamp as uint32),
            AV_TIME_BASE_Q,
            AV_MILLI_TIME_BASE_Q
          )

        if (pts >= timestamp) {
          task.ended = false
          task.stats.videoCurrentTime = pts
          task.lastNotifyPTS = pts
          task.currentPTS = pts
          task.masterTimer.setMasterTime(timestamp)
          task.lastMasterPts = timestamp
          logger.debug(`got first video frame after syncSeekTime, pts: ${!isPointer(task.backFrame)
            ? static_cast<int64>(task.backFrame.timestamp as uint32)
            : task.backFrame.pts
          }(${task.currentPTS}ms), taskId: ${task.taskId}`)
          break
        }

        if (!isPointer(task.backFrame)) {
          if (defined(ENABLE_LOG_TRACE)) {
            logger.trace(`skip video frame pts: ${task.backFrame.timestamp}(${pts}ms), which is earlier then the seeked time(${timestamp}ms), taskId: ${task.taskId}`)
          }
          task.backFrame.close()
          if (isAlphaVideoFrame(task.backFrame)) {
            task.backFrame.alpha.close()
          }
        }
        else {
          if (defined(ENABLE_LOG_TRACE)) {
            logger.trace(`skip video frame pts: ${task.backFrame.pts}(${pts}ms), which is earlier then the seeked time(${timestamp}ms), taskId: ${task.taskId}`)
          }
          task.avframePool.release(task.backFrame)
        }
      }
      logger.debug(`sync seek time end, taskId: ${task.taskId}`)
    }
  }

  public async isEnd(taskId: string) {
    const task = this.tasks.get(taskId)
    if (task) {
      return task.ended
    }
  }

  public async afterSeek(taskId: string, timestamp: int64) {
    const task = this.tasks.get(taskId)
    if (task) {

      if (task.ended) {
        task.seeking = false
        task.controlIPCPort.notify('ended')
        if (task.afterPullResolver) {
          task.afterPullResolver()
          task.afterPullResolver = null
        }
        logger.debug(`after seek end with task ended, taskId: ${task.taskId}`)
        return
      }

      task.frontFrame = await this.pullFrame(task)

      if (is.number(task.frontFrame) && task.frontFrame < 0) {
        task.frontFrame = null
        task.frontBuffered = false
        task.ended = true
      }
      else {
        task.frontBuffered = true
        task.ended = false
      }

      if (task.afterPullResolver) {
        if (task.backFrame) {
          if (!isPointer(task.backFrame)) {
            task.backFrame.close()
            if (isAlphaVideoFrame(task.backFrame)) {
              task.backFrame.alpha.close()
            }
          }
          else {
            task.avframePool.release(task.backFrame)
          }
          task.backFrame = null
        }
        if (task.frontFrame) {
          if (!isPointer(task.frontFrame)) {
            task.frontFrame.close()
            if (isAlphaVideoFrame(task.frontFrame)) {
              task.frontFrame.alpha.close()
            }
          }
          else {
            task.avframePool.release(task.frontFrame)
          }
          task.frontFrame = null
        }
        task.seeking = false
        task.ended = true
        task.afterPullResolver()
        task.afterPullResolver = null
        logger.debug(`after seek end with unregisterTask call, taskId: ${task.taskId}`)
        return
      }

      task.adjust = AdjustStatus.None
      task.lastRenderTimestamp = getTimestamp()

      task.currentPTS = isPointer(task.backFrame)
        ? avRescaleQ2(
          task.backFrame.pts,
          addressof(task.backFrame.timeBase),
          AV_MILLI_TIME_BASE_Q
        )
        : avRescaleQ(
          static_cast<int64>(task.backFrame.timestamp as uint32),
          AV_TIME_BASE_Q,
          AV_MILLI_TIME_BASE_Q
        )
      task.stats.videoCurrentTime = task.currentPTS

      task.seeking = false
      if (!task.pausing) {
        task.loop.start()
      }
      else if (task.backFrame) {
        task.render.render(task.backFrame, (task.backFrame as AlphaVideoFrame).alpha)
      }

      logger.debug(`after seek end, taskId: ${task.taskId}`)
    }
  }

  public async renderNextFrame(taskId: string) {
    const task = this.tasks.get(taskId)
    if (task) {
      if (task.backFrame) {
        const pts = isPointer(task.backFrame)
          ? avRescaleQ2(
            task.backFrame.pts,
            addressof(task.backFrame.timeBase),
            AV_MILLI_TIME_BASE_Q
          )
          : avRescaleQ(
            static_cast<int64>(task.backFrame.timestamp as uint32),
            AV_TIME_BASE_Q,
            AV_MILLI_TIME_BASE_Q
          )
        task.render.render(task.backFrame, (task.backFrame as AlphaVideoFrame).alpha)
        task.stats.videoCurrentTime = pts
        task.stats.videoFrameRenderCount++
        task.currentPTS = pts
        task.lastMasterPts = pts
        this.swap(task)
      }
    }
  }

  public async registerTask(options: VideoRenderTaskOptions): Promise<number> {
    if (this.tasks.has(options.taskId)) {
      return errorType.INVALID_OPERATE
    }
    return await this.createTask(options)
  }

  public async unregisterTask(id: string): Promise<void> {
    const task = this.tasks.get(id)
    if (task) {
      const started = !!task.loop
      if (task.loop) {
        await task.loop.stopBeforeNextTick()
        task.loop.destroy()
        task.loop = null
      }

      if (started && !task.ended && !task.frontFrame) {
        await new Promise<void>((resolve) => {
          task.afterPullResolver = resolve
        })
      }
      if (task.render) {
        if (task.renderRedyed) {
          task.render.clear()
        }
        task.render.destroy()
        task.render = null
      }
      if (task.backFrame) {
        if (isPointer(task.backFrame)) {
          if (task.backFrame > 0) {
            task.avframePool.release(task.backFrame)
          }
        }
        else {
          task.backFrame.close()
          if (isAlphaVideoFrame(task.backFrame)) {
            task.backFrame.alpha.close()
          }
        }
        task.backFrame = null
      }
      if (task.frontFrame) {
        if (isPointer(task.frontFrame)) {
          if (task.frontFrame > 0) {
            task.avframePool.release(task.frontFrame)
          }
        }
        else {
          task.frontFrame.close()
          if (isAlphaVideoFrame(task.frontFrame)) {
            task.frontFrame.alpha.close()
          }
        }
        task.frontFrame = null
      }
      task.leftIPCPort.destroy()
      task.controlIPCPort.destroy()
      this.tasks.delete(id)
      logger.debug(`unregisterTask task, taskId: ${id}`)
    }
  }
}
