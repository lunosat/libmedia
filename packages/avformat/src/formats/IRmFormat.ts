/*
 * libmedia RealMedia (.rm / .rmvb) decoder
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
 * The parsing lives in rm/RmDemuxer.ts (plain TypeScript, tested against FFmpeg); this maps its tracks and packets
 * onto AVStream / AVPacket.
 */

import type { AVIFormatContext } from '../AVFormatContext'
import IFormat from './IFormat'
import { RmDemuxer, type RmCodec, type RmPacket, type RmReader } from './rm/RmDemuxer'

import {
  memcpyFromUint8Array,
  mapUint8Array
} from '@libmedia/cheap'

import {
  AVFormat,
  AVSeekFlags,
  AVMediaType,
  AVCodecID,
  type AVPacket,
  type AVStream,
  avMalloc,
  addAVPacketData,
  AVPacketFlags,
  AVPacketSideDataType,
  NOPTS_VALUE_BIGINT,
  avRescaleQ,
  errorType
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

const CODEC_IDS: Record<RmCodec, AVCodecID> = {
  rv10: AVCodecID.AV_CODEC_ID_RV10,
  rv20: AVCodecID.AV_CODEC_ID_RV20,
  rv30: AVCodecID.AV_CODEC_ID_RV30,
  rv40: AVCodecID.AV_CODEC_ID_RV40,
  cook: AVCodecID.AV_CODEC_ID_COOK,
  atrac3: AVCodecID.AV_CODEC_ID_ATRAC3,
  sipr: AVCodecID.AV_CODEC_ID_SIPR,
  aac: AVCodecID.AV_CODEC_ID_AAC,
  ac3: AVCodecID.AV_CODEC_ID_AC3,
  ra_144: AVCodecID.AV_CODEC_ID_RA_144,
  ra_288: AVCodecID.AV_CODEC_ID_RA_288,
  ralf: AVCodecID.AV_CODEC_ID_RALF,
  clearvideo: AVCodecID.AV_CODEC_ID_NONE,
  none: AVCodecID.AV_CODEC_ID_NONE
}

export default class IRmFormat extends IFormat {

  public type: AVFormat = AVFormat.RM

  private demuxer: RmDemuxer

  private streamOf: AVStream[] = []

  public init(formatContext: AVIFormatContext): void {
    formatContext.ioReader.setEndian(true)
    this.demuxer = new RmDemuxer(formatContext.ioReader as unknown as RmReader)
  }

  public async readHeader(formatContext: AVIFormatContext): Promise<number> {
    let header: Awaited<ReturnType<RmDemuxer['readHeader']>>
    try {
      header = await this.demuxer.readHeader()
    }
    catch (error) {
      logger.error(`the file is not a readable RealMedia file: ${error}`)
      return errorType.DATA_INVALID
    }

    Object.assign(formatContext.metadata, header.metadata)

    for (const track of header.tracks) {
      const stream = formatContext.createStream()
      this.streamOf[track.index] = stream
      stream.id = track.id
      stream.timeBase.num = track.timeBase.num
      stream.timeBase.den = track.timeBase.den
      stream.startTime = static_cast<int64>(track.startTime)
      if (track.duration) {
        stream.duration = static_cast<int64>(track.duration)
      }

      const codecpar = stream.codecpar
      codecpar.codecId = CODEC_IDS[track.codec]
      codecpar.codecTag = track.codecTag
      codecpar.bitrate = static_cast<int64>(track.bitrate)
      if (track.type === 'video') {
        codecpar.codecType = AVMediaType.AVMEDIA_TYPE_VIDEO
        codecpar.width = track.width
        codecpar.height = track.height
        if (track.framerate.num) {
          codecpar.framerate.num = track.framerate.num
          codecpar.framerate.den = track.framerate.den
        }
      }
      else {
        codecpar.codecType = AVMediaType.AVMEDIA_TYPE_AUDIO
        codecpar.sampleRate = track.sampleRate
        codecpar.chLayout.nbChannels = track.channels
        codecpar.blockAlign = track.blockAlign
        if (track.frameSamples) {
          codecpar.frameSize = track.frameSamples
        }
      }
      if (track.extradata?.length) {
        const size = track.extradata.length
        codecpar.extradata = avMalloc(reinterpret_cast<size>(size))
        codecpar.extradataSize = size
        memcpyFromUint8Array(codecpar.extradata, reinterpret_cast<size>(size), track.extradata)
        stream.sideData[AVPacketSideDataType.AV_PKT_DATA_NEW_EXTRADATA] = mapUint8Array(
          codecpar.extradata,
          reinterpret_cast<size>(size)
        ).slice()
        if (codecpar.codecId === AVCodecID.AV_CODEC_ID_AAC) {
          aac.parseAVCodecParameters(stream)
        }
      }
    }

    if (!formatContext.streams.length) {
      logger.error('no audio or video stream in the RealMedia file')
      return errorType.DATA_INVALID
    }
    return 0
  }

  private writePacket(avpacket: pointer<AVPacket>, packet: RmPacket) {
    const stream = this.streamOf[packet.track.index]
    const size = packet.data.length
    const data: pointer<uint8> = avMalloc(reinterpret_cast<size>(size))
    memcpyFromUint8Array(data, reinterpret_cast<size>(size), packet.data)
    addAVPacketData(avpacket, data, size)
    avpacket.timeBase.num = stream.timeBase.num
    avpacket.timeBase.den = stream.timeBase.den
    avpacket.streamIndex = stream.index
    avpacket.pts = isNaN(packet.pts) ? NOPTS_VALUE_BIGINT : static_cast<int64>(Math.round(packet.pts))
    avpacket.dts = isNaN(packet.dts) ? avpacket.pts : static_cast<int64>(Math.round(packet.dts))
    if (packet.duration) {
      avpacket.duration = static_cast<int64>(packet.duration)
    }
    avpacket.pos = packet.pos
    if (packet.key) {
      avpacket.flags |= AVPacketFlags.AV_PKT_FLAG_KEY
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
      const packet = await this.demuxer.readPacket()
      if (!packet) {
        return IOError.END
      }
      this.writePacket(avpacket, packet)
      return 0
    }
    catch (error) {
      return this.ioFailure(formatContext, error)
    }
  }

  public async seek(formatContext: AVIFormatContext, stream: AVStream, timestamp: int64, flags: int32): Promise<int64> {
    const now = formatContext.ioReader.getPos()
    try {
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
