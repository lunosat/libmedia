/*
 * libmedia ASF (.asf / .wmv / .wma) decoder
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
 * The parsing lives in asf/AsfDemuxer.ts (plain TypeScript, tested against FFmpeg); this maps its tracks and packets
 * onto AVStream / AVPacket.
 */

import type { AVIFormatContext } from '../AVFormatContext'
import IFormat from './IFormat'
import { AsfDemuxer, AsfProtectedError, type AsfPacket, type AsfReader, type AsfTrack } from './asf/AsfDemuxer'
import MpegAudioFramer, { type MpegAudioFrame } from './avi/MpegAudioFramer'
import { getBmpCodecId } from './riff/riff'
import { getWavCodecId } from './riff/iriff'

import {
  memcpyFromUint8Array,
  mapUint8Array
} from '@libmedia/cheap'

import {
  AVFormat,
  AVSeekFlags,
  AVMediaType,
  AVCodecID,
  AVCodecParameterFlags,
  type AVPacket,
  type AVStream,
  AVStreamMetadataKey,
  avMalloc,
  addAVPacketData,
  AVPacketFlags,
  AVPacketSideDataType,
  avRescaleQ,
  errorType,
  nalu as naluUtil
} from '@libmedia/avutil'

import {
  AV_MILLI_TIME_BASE_Q,
  aac
} from '@libmedia/avutil/internal'

import {
  logger
} from '@libmedia/common'

import {
  IOError
} from '@libmedia/common/io'

/** ASF gives the decoding time only: the frames of these get their time from the decoder's output order. */
const REORDERED = [
  AVCodecID.AV_CODEC_ID_VC1,
  AVCodecID.AV_CODEC_ID_H264,
  AVCodecID.AV_CODEC_ID_HEVC,
  AVCodecID.AV_CODEC_ID_MPEG2VIDEO,
  AVCodecID.AV_CODEC_ID_MPEG4
]

export default class IAsfFormat extends IFormat {

  public type: AVFormat = AVFormat.ASF

  private demuxer: AsfDemuxer

  private streamOf: AVStream[] = []

  /** MPEG audio objects may not end on a frame boundary: cut into frames again. */
  private framers: Map<number, MpegAudioFramer> = new Map()

  private framed: { stream: AVStream, frame: MpegAudioFrame }[] = []

  public init(formatContext: AVIFormatContext): void {
    formatContext.ioReader.setEndian(false)
    this.demuxer = new AsfDemuxer(formatContext.ioReader as unknown as AsfReader)
  }

  private setVideo(stream: AVStream, track: AsfTrack) {
    const codecpar = stream.codecpar
    codecpar.codecType = AVMediaType.AVMEDIA_TYPE_VIDEO
    codecpar.codecId = getBmpCodecId(track.codecTag) || AVCodecID.AV_CODEC_ID_NONE
    codecpar.width = track.width
    codecpar.height = track.height
    codecpar.bitsPerCodedSample = track.bitsPerSample
    if (track.frameTime) {
      codecpar.framerate.num = 10000000
      codecpar.framerate.den = track.frameTime
    }
    if (track.aspect.num) {
      codecpar.sampleAspectRatio.num = track.aspect.num
      codecpar.sampleAspectRatio.den = track.aspect.den
    }
    if (REORDERED.includes(codecpar.codecId)
      // WMV3: max_b_frames of the sequence header
      || codecpar.codecId === AVCodecID.AV_CODEC_ID_WMV3 && track.extradata?.length >= 4 && (track.extradata[3] >> 4 & 7)
    ) {
      codecpar.flags |= AVCodecParameterFlags.AV_CODECPAR_FLAG_NO_PTS
    }
  }

  private setAudio(stream: AVStream, track: AsfTrack) {
    const codecpar = stream.codecpar
    codecpar.codecType = AVMediaType.AVMEDIA_TYPE_AUDIO
    codecpar.codecId = getWavCodecId(track.codecTag, track.bitsPerSample)
    codecpar.sampleRate = track.sampleRate
    codecpar.chLayout.nbChannels = track.channels
    codecpar.blockAlign = track.blockAlign
    codecpar.bitsPerCodedSample = track.bitsPerSample
    if (codecpar.codecId === AVCodecID.AV_CODEC_ID_MP3
      || codecpar.codecId === AVCodecID.AV_CODEC_ID_MP2
      || codecpar.codecId === AVCodecID.AV_CODEC_ID_MP1
    ) {
      this.framers.set(stream.index, new MpegAudioFramer({ num: 1, den: 1000 }, false))
    }
  }

  private setExtradata(stream: AVStream, extradata: Uint8Array) {
    const codecpar = stream.codecpar
    const size = extradata.length
    codecpar.extradata = avMalloc(reinterpret_cast<size>(size))
    codecpar.extradataSize = size
    memcpyFromUint8Array(codecpar.extradata, reinterpret_cast<size>(size), extradata)
    stream.sideData[AVPacketSideDataType.AV_PKT_DATA_NEW_EXTRADATA] = mapUint8Array(
      codecpar.extradata,
      reinterpret_cast<size>(size)
    ).slice()
    if (codecpar.codecId === AVCodecID.AV_CODEC_ID_AAC) {
      aac.parseAVCodecParameters(stream)
    }
  }

  public async readHeader(formatContext: AVIFormatContext): Promise<number> {
    let header: Awaited<ReturnType<AsfDemuxer['readHeader']>>
    try {
      header = await this.demuxer.readHeader()
    }
    catch (error) {
      if (error instanceof AsfProtectedError) {
        logger.error(`cannot play: ${error.message}`)
        return errorType.DRM_PROTECTED
      }
      logger.error(`the file is not a readable ASF file: ${error}`)
      return errorType.DATA_INVALID
    }

    Object.assign(formatContext.metadata, header.metadata)

    for (const track of header.tracks) {
      const stream = formatContext.createStream()
      this.streamOf[track.index] = stream
      stream.id = track.id
      stream.timeBase.num = 1
      stream.timeBase.den = 1000
      stream.startTime = 0n
      if (track.duration) {
        stream.duration = static_cast<int64>(track.duration)
      }
      if (track.language) {
        stream.metadata[AVStreamMetadataKey.LANGUAGE] = track.language
      }

      const codecpar = stream.codecpar
      codecpar.codecTag = track.codecTag
      codecpar.bitrate = static_cast<int64>(track.bitrate)
      if (track.type === 'video') {
        this.setVideo(stream, track)
      }
      else {
        this.setAudio(stream, track)
      }
      if (track.extradata?.length) {
        this.setExtradata(stream, track.extradata)
      }
      if (codecpar.codecId === AVCodecID.AV_CODEC_ID_H264 || codecpar.codecId === AVCodecID.AV_CODEC_ID_HEVC) {
        const extradata = stream.sideData[AVPacketSideDataType.AV_PKT_DATA_NEW_EXTRADATA]
        if (!extradata || naluUtil.isAnnexb(extradata)) {
          codecpar.flags |= AVCodecParameterFlags.AV_CODECPAR_FLAG_H26X_ANNEXB
        }
      }
    }

    if (!formatContext.streams.length) {
      logger.error('no audio or video stream in the ASF file')
      return errorType.DATA_INVALID
    }
    return 0
  }

  private setData(avpacket: pointer<AVPacket>, stream: AVStream, bytes: Uint8Array, dts: int64, pos: int64) {
    const size = bytes.length
    const data: pointer<uint8> = avMalloc(reinterpret_cast<size>(size))
    memcpyFromUint8Array(data, reinterpret_cast<size>(size), bytes)
    addAVPacketData(avpacket, data, size)
    avpacket.timeBase.num = stream.timeBase.num
    avpacket.timeBase.den = stream.timeBase.den
    avpacket.streamIndex = stream.index
    avpacket.dts = dts
    avpacket.pos = pos
    if (!(stream.codecpar.flags & AVCodecParameterFlags.AV_CODECPAR_FLAG_NO_PTS)) {
      avpacket.pts = dts
    }
  }

  private writePacket(avpacket: pointer<AVPacket>, stream: AVStream, packet: AsfPacket) {
    this.setData(avpacket, stream, packet.data, static_cast<int64>(packet.time), packet.pos)
    if (packet.key) {
      avpacket.flags |= AVPacketFlags.AV_PKT_FLAG_KEY
    }
    if (stream.codecpar.flags & AVCodecParameterFlags.AV_CODECPAR_FLAG_H26X_ANNEXB) {
      avpacket.flags |= AVPacketFlags.AV_PKT_FLAG_H26X_ANNEXB
    }
  }

  private ioFailure(formatContext: AVIFormatContext, error: unknown) {
    if (formatContext.ioReader.error !== IOError.END
      && formatContext.ioReader.error !== IOError.ABORT
    ) {
      logger.error(`read packet error, ${error}`)
      return errorType.DATA_INVALID
    }
    return formatContext.ioReader.error
  }

  public async readAVPacket(formatContext: AVIFormatContext, avpacket: pointer<AVPacket>): Promise<number> {
    try {
      while (true) {
        const queued = this.framed.shift()
        if (queued) {
          const { stream, frame } = queued
          this.setData(avpacket, stream, frame.data, frame.dts, frame.pos)
          avpacket.duration = frame.duration
          avpacket.flags |= AVPacketFlags.AV_PKT_FLAG_KEY
          return 0
        }
        const packet = await this.demuxer.readPacket()
        if (!packet) {
          return IOError.END
        }
        const stream = this.streamOf[packet.track.index]
        const framer = this.framers.get(stream.index)
        if (!framer) {
          this.writePacket(avpacket, stream, packet)
          return 0
        }
        for (const frame of framer.push(packet.data, static_cast<int64>(packet.time), packet.pos)) {
          this.framed.push({ stream, frame })
        }
      }
    }
    catch (error) {
      return this.ioFailure(formatContext, error)
    }
  }

  public async seek(formatContext: AVIFormatContext, stream: AVStream, timestamp: int64, flags: int32): Promise<int64> {
    const now = formatContext.ioReader.getPos()
    try {
      this.framed.length = 0
      this.framers.forEach((framer) => framer.reset())
      if (flags & AVSeekFlags.BYTE) {
        await this.demuxer.seekByte(timestamp)
        return now
      }
      const ms = Number(avRescaleQ(timestamp, stream.timeBase, AV_MILLI_TIME_BASE_Q))
      const got = await this.demuxer.seekTo(ms)
      if (isNaN(got)) {
        return static_cast<int64>(errorType.OPERATE_NOT_SUPPORT)
      }
      return now
    }
    catch (error) {
      logger.error(`seek failed, ${error}`)
      return static_cast<int64>(errorType.OPERATE_NOT_SUPPORT)
    }
  }

  public getAnalyzeStreamsCount(): number {
    return this.demuxer.tracks.length
  }
}
