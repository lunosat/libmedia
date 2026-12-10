/*
 * libmedia RealMedia (.rm / .rmvb) demuxer core
 *
 * Port of FFmpeg's libavformat/rmdec.c (LGPL-2.1+) and the timestamp logic of libavcodec/rv34_parser.c, for StellaPlay.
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
 * Plain TypeScript, no cheap/libmedia structures: IRmFormat maps what this returns onto AVStream / AVPacket, and the
 * test harness runs it in Node against FFmpeg's framemd5.
 *
 * What it does beyond reading chunks:
 * - RealVideo frames split into slices across packets are put back together in the layout FFmpeg's rv10/rv34
 *   decoders expect (1 byte slice count - 1, then (1, offset) as two little-endian uint32 per slice, then the data);
 * - RV30/RV40 B-frames have no usable container timestamp: the presentation time comes from the 13-bit picture
 *   timestamp in the frame header, relative to the last I/P frame (as rv34_parser.c does), and dts is made up so it
 *   only goes forward;
 * - interleaved RealAudio (genr for Cook/ATRAC3, Int4 for 28.8, sipr) is de-interleaved per super block, and every
 *   frame that comes out gets a timestamp (the container only stamps the super block);
 * - seeking works without the index (it is often missing or, as in many files cut short, points past the end): an
 *   interpolation search over the file finds a video keyframe at or before the target, and every keyframe seen while
 *   playing or searching is remembered.
 */

export interface RmReader {
  readUint8(): Promise<number>
  readUint16(): Promise<number>
  readUint32(): Promise<number>
  readString(length: number): Promise<string>
  readBuffer(length: number): Promise<Uint8Array>
  skip(length: number): Promise<void>
  seek(pos: bigint): Promise<void>
  getPos(): bigint
  fileSize(): Promise<bigint>
}

export type RmCodec = 'rv10' | 'rv20' | 'rv30' | 'rv40' | 'cook' | 'atrac3' | 'sipr' | 'aac' | 'ac3' | 'ra_144' | 'ra_288'
  | 'ralf' | 'clearvideo' | 'none'

export interface RmTrack {
  /** Position among the tracks this demuxer exposes (IRmFormat creates streams in this order). */
  index: number
  /** RealMedia stream number (+ MLTI sub-stream << 16), as in the packet headers. */
  id: number
  type: 'video' | 'audio'
  codec: RmCodec
  codecTag: number
  /** Time base of pts/dts/duration of this track's packets. Video: 1/1000; audio: 1/sampleRate when known. */
  timeBase: { num: number, den: number }
  /** In timeBase units; 0 when unknown. */
  duration: number
  startTime: number
  bitrate: number
  extradata: Uint8Array | null
  width: number
  height: number
  /** Frames per second (num/den), 0/1 when unknown. */
  framerate: { num: number, den: number }
  sampleRate: number
  channels: number
  blockAlign: number
  /** Samples per audio frame for the frames this demuxer returns, 0 when unknown. */
  frameSamples: number
}

export interface RmPacket {
  track: RmTrack
  data: Uint8Array
  /** In track.timeBase units; NaN when unknown. */
  pts: number
  dts: number
  duration: number
  key: boolean
  pos: bigint
}

export interface RmHeader {
  tracks: RmTrack[]
  /** Milliseconds. */
  duration: number
  metadata: Record<string, string>
}

const enum Deint {
  GENR = 'genr',
  INT0 = 'Int0',
  INT4 = 'Int4',
  SIPR = 'sipr',
  VBRF = 'vbrf',
  VBRS = 'vbrs'
}

const CODEC_TAGS: Record<string, RmCodec> = {
  'RV10': 'rv10',
  'RV20': 'rv20',
  'RVTR': 'rv20',
  'RV30': 'rv30',
  'RV40': 'rv40',
  'dnet': 'ac3',
  'lpcJ': 'ra_144',
  '28_8': 'ra_288',
  'cook': 'cook',
  'atrc': 'atrac3',
  'sipr': 'sipr',
  'raac': 'aac',
  'racp': 'aac',
  'LSD:': 'ralf',
  'CLV1': 'clearvideo'
}

const SIPR_SUBPK_SIZE = [29, 19, 37, 20]

const SIPR_SWAPS = [
  [0, 63], [1, 22], [2, 44], [3, 90], [5, 81], [7, 31], [8, 86], [9, 58],
  [10, 36], [12, 68], [13, 39], [14, 73], [15, 53], [16, 69], [17, 57], [19, 88],
  [20, 34], [21, 71], [24, 46], [25, 94], [26, 54], [28, 75], [29, 50], [32, 70],
  [33, 92], [35, 74], [38, 85], [40, 56], [42, 87], [43, 65], [45, 59], [48, 79],
  [49, 93], [51, 89], [55, 95], [61, 76], [67, 83], [77, 80]
]

const METADATA_KEYS = ['title', 'author', 'copyright', 'comment']

const INDX = 0x494E4458
const DATA = 0x44415441

/** ff_rm_reorder_sipr_data: swaps 4-bit nibble blocks of a SIPR super block in place. */
export function reorderSipr(buf: Uint8Array, subPacketH: number, frameSize: number) {
  const bs = Math.floor(subPacketH * frameSize * 2 / 96)
  for (let n = 0; n < 38; n++) {
    let i = bs * SIPR_SWAPS[n][0]
    let o = bs * SIPR_SWAPS[n][1]
    for (let j = 0; j < bs; j++, i++, o++) {
      const x = (buf[i >> 1] >> (4 * (i & 1))) & 0xF
      const y = (buf[o >> 1] >> (4 * (o & 1))) & 0xF
      buf[o >> 1] = (x << (4 * (o & 1))) | (buf[o >> 1] & (0xF << (4 * ((o & 1) ^ 1))))
      buf[i >> 1] = (y << (4 * (i & 1))) | (buf[i >> 1] & (0xF << (4 * ((i & 1) ^ 1))))
    }
  }
}

function wl32(buf: Uint8Array, offset: number, value: number) {
  buf[offset] = value & 0xff
  buf[offset + 1] = (value >>> 8) & 0xff
  buf[offset + 2] = (value >>> 16) & 0xff
  buf[offset + 3] = (value >>> 24) & 0xff
}

function rb32(buf: Uint8Array, offset: number) {
  return ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0
}

function rb16(buf: Uint8Array, offset: number) {
  return (buf[offset] << 8) | buf[offset + 1]
}

function tagOf(s: string) {
  return (s.charCodeAt(0) | (s.charCodeAt(1) << 8) | (s.charCodeAt(2) << 16) | (s.charCodeAt(3) << 24)) >>> 0
}

interface TrackState {
  track: RmTrack
  // video frame being assembled from slices
  videoBuf: Uint8Array | null
  videoBufSize: number
  videoBufPos: number
  curPicNum: number
  curSlice: number
  slices: number
  pktPos: bigint
  frameKey: boolean
  // rv34 timestamps (ms)
  keyDts: number
  keyPts: number
  lastRefPts: number
  frameDuration: number
  // audio de-interleaving
  deint: string
  subPacketH: number
  subPacketSize: number
  codedFrameSize: number
  audioFrameSize: number
  subPacketCnt: number
  audioBuf: Uint8Array | null
  /** ms of the super block being filled */
  audioTimestamp: number
  audioPos: bigint
  /** after a seek: drop audio until a super block starts (flag 2) */
  waitAudioKey: boolean
  /** after a seek: drop video until a keyframe */
  waitVideoKey: boolean
  /**
   * I/P frames since the seek: B-frames are dropped until there are two, since the ones right after the keyframe
   * reference a frame before it (the rv decoders reject them: "B-frame without reference data")
   */
  refsSinceSeek: number
  /** ac3 in RealMedia ('dnet') is byte swapped */
  swapBytes: boolean
  /** keyframes seen (ascending by pos): seek index */
  keys: { pos: bigint, ts: number }[]
  /** keys came from the file's INDX chunk: complete, no need to search between them */
  indexed: boolean
}

export interface RmDemuxerOptions {
  /** Use the INDX chunk when the file has one (default true; false is for testing the search). */
  useIndex?: boolean
}

interface SyncResult {
  state: TrackState
  len: number
  ts: number
  flags: number
  pos: bigint
}

export class RmDemuxer {

  private reader: RmReader
  private states: TrackState[] = []
  private remainingLen = 0
  private currentStream = -1
  private queue: RmPacket[] = []
  private dataStart = 0n
  private dataEnd = 0n
  private fileSize = 0n
  private duration = 0
  private videoState: TrackState | null = null
  private options: RmDemuxerOptions

  constructor(reader: RmReader, options: RmDemuxerOptions = {}) {
    this.reader = reader
    this.options = options
  }

  public get tracks() {
    return this.states.map((s) => s.track)
  }

  private async str(length: number) {
    if (!length) {
      return ''
    }
    const buf = await this.reader.readBuffer(length)
    let end = buf.indexOf(0)
    if (end < 0) {
      end = buf.length
    }
    let s = ''
    for (let i = 0; i < end; i++) {
      s += String.fromCharCode(buf[i])
    }
    return s
  }

  private async str8() {
    return this.str(await this.reader.readUint8())
  }

  private async readMetadata(wide: boolean, metadata: Record<string, string>) {
    for (const key of METADATA_KEYS) {
      const len = wide ? await this.reader.readUint16() : await this.reader.readUint8()
      if (len > 0) {
        const value = await this.str(len)
        if (value) {
          metadata[key] = value
        }
      }
    }
  }

  private newState(id: number): TrackState {
    return {
      track: {
        index: -1,
        id,
        type: 'video',
        codec: 'none',
        codecTag: 0,
        timeBase: { num: 1, den: 1000 },
        duration: 0,
        startTime: 0,
        bitrate: 0,
        extradata: null,
        width: 0,
        height: 0,
        framerate: { num: 0, den: 1 },
        sampleRate: 0,
        channels: 0,
        blockAlign: 0,
        frameSamples: 0
      },
      videoBuf: null,
      videoBufSize: 0,
      videoBufPos: 0,
      curPicNum: -1,
      curSlice: 0,
      slices: 0,
      pktPos: 0n,
      frameKey: false,
      keyDts: NaN,
      keyPts: 0,
      lastRefPts: NaN,
      frameDuration: 40,
      deint: Deint.INT0,
      subPacketH: 0,
      subPacketSize: 0,
      codedFrameSize: 0,
      audioFrameSize: 0,
      subPacketCnt: 0,
      audioBuf: null,
      audioTimestamp: NaN,
      audioPos: 0n,
      waitAudioKey: false,
      waitVideoKey: false,
      refsSinceSeek: 2,
      swapBytes: false,
      keys: [],
      indexed: false
    }
  }

  /** rm_read_audio_stream_info for a '.ra\xfd' type-specific header (versions 3, 4 and 5). Returns false to drop the track. */
  private async readAudioInfo(state: TrackState, metadata: Record<string, string>): Promise<boolean> {
    const r = this.reader
    const track = state.track
    track.type = 'audio'
    const version = await r.readUint16()
    if (version === 3) {
      const headerSize = await r.readUint16()
      const start = r.getPos()
      await r.skip(8)
      const bytesPerMinute = await r.readUint16()
      await r.skip(4)
      await this.readMetadata(false, metadata)
      if (start + BigInt(headerSize) >= r.getPos() + 2n) {
        await r.readUint8()
        await this.str8()
      }
      if (start + BigInt(headerSize) > r.getPos()) {
        await r.skip(Number(start + BigInt(headerSize) - r.getPos()))
      }
      if (bytesPerMinute) {
        track.bitrate = Math.floor(8 * bytesPerMinute / 60)
      }
      track.sampleRate = 8000
      track.channels = 1
      track.codec = 'ra_144'
      state.deint = Deint.INT0
      return true
    }
    await r.skip(2)
    await r.readUint32() // .ra4 / .ra5
    await r.readUint32() // data size
    await r.readUint16() // version2
    await r.readUint32() // header size
    const flavor = await r.readUint16()
    const codedFrameSize = await r.readUint32()
    if (codedFrameSize > 0x7fffffff) {
      return false
    }
    state.codedFrameSize = codedFrameSize
    await r.readUint32()
    const bytesPerMinute = await r.readUint32()
    if (version === 4 && bytesPerMinute) {
      track.bitrate = Math.floor(8 * bytesPerMinute / 60)
    }
    await r.readUint32()
    const subPacketH = state.subPacketH = await r.readUint16()
    track.blockAlign = await r.readUint16()
    const subPacketSize = state.subPacketSize = await r.readUint16()
    await r.readUint16()
    if (version === 5) {
      await r.skip(6)
    }
    track.sampleRate = await r.readUint16()
    await r.readUint32()
    track.channels = await r.readUint16()
    let codecTag: string
    if (version === 5) {
      state.deint = await r.readString(4)
      codecTag = await r.readString(4)
    }
    else {
      state.deint = await this.str8()
      codecTag = await this.str8()
    }
    track.codecTag = codecTag.length === 4 ? tagOf(codecTag) : 0
    track.codec = CODEC_TAGS[codecTag] ?? 'none'

    switch (track.codec) {
      case 'ac3':
        state.swapBytes = true
        break
      case 'ra_288':
        state.audioFrameSize = track.blockAlign
        track.blockAlign = state.codedFrameSize
        break
      case 'cook':
      case 'atrac3':
      case 'sipr': {
        await r.readUint16()
        await r.readUint8()
        if (version === 5) {
          await r.readUint8()
        }
        const codecDataLength = await r.readUint32()
        if (codecDataLength > (1 << 24)) {
          return false
        }
        state.audioFrameSize = track.blockAlign
        if (track.codec === 'sipr') {
          if (flavor > 3) {
            return false
          }
          track.blockAlign = SIPR_SUBPK_SIZE[flavor]
        }
        else {
          if (subPacketSize <= 0) {
            return false
          }
          track.blockAlign = subPacketSize
        }
        if (codecDataLength) {
          track.extradata = await r.readBuffer(codecDataLength)
        }
        break
      }
      case 'aac': {
        await r.readUint16()
        await r.readUint8()
        if (version === 5) {
          await r.readUint8()
        }
        const codecDataLength = await r.readUint32()
        if (codecDataLength > (1 << 24)) {
          return false
        }
        if (codecDataLength >= 1) {
          await r.readUint8()
          if (codecDataLength > 1) {
            track.extradata = await r.readBuffer(codecDataLength - 1)
          }
        }
        break
      }
    }

    switch (state.deint) {
      case Deint.INT4:
        if (state.codedFrameSize > state.audioFrameSize
          || subPacketH <= 1
          || state.codedFrameSize * subPacketH !== 2 * state.audioFrameSize
        ) {
          return false
        }
        break
      case Deint.GENR:
        if (state.subPacketSize <= 0
          || state.subPacketSize > state.audioFrameSize
          || state.audioFrameSize % state.subPacketSize
        ) {
          return false
        }
        break
      case Deint.SIPR:
      case Deint.INT0:
      case Deint.VBRS:
      case Deint.VBRF:
        break
      default:
        return false
    }
    if (state.deint === Deint.INT4 || state.deint === Deint.GENR || state.deint === Deint.SIPR) {
      if (track.blockAlign <= 0
        || state.audioFrameSize * subPacketH > 0x7fffffff
        || state.audioFrameSize * subPacketH < track.blockAlign
      ) {
        return false
      }
      state.audioBuf = new Uint8Array(state.audioFrameSize * subPacketH)
    }
    return true
  }

  /** ff_rm_read_mdpr_codecdata. Returns false when the stream is not one we expose (logical-fileinfo, unknown...). */
  private async readCodecData(state: TrackState, size: number, mime: string, metadata: Record<string, string>): Promise<boolean> {
    const r = this.reader
    if (!size) {
      return false
    }
    const codecPos = r.getPos()
    let keep = false
    const v = await r.readUint32()
    if (v === 0x2E7261FD) {
      keep = await this.readAudioInfo(state, metadata)
    }
    else if (v === 0x4C53443A) {
      // LSD: (RealAudio Lossless): the whole block is the codec data
      await r.seek(codecPos)
      state.track.extradata = await r.readBuffer(size)
      state.track.type = 'audio'
      state.track.codec = 'ralf'
      state.track.codecTag = tagOf('LSD:')
      keep = true
    }
    else if (mime === 'logical-fileinfo') {
      keep = false
    }
    else {
      const vido = await r.readString(4)
      if (vido === 'VIDO') {
        const tag = await r.readString(4)
        const codec = CODEC_TAGS[tag]
        if (codec && codec !== 'clearvideo') {
          const track = state.track
          track.type = 'video'
          track.codec = codec
          track.codecTag = tagOf(tag)
          track.width = await r.readUint16()
          track.height = await r.readUint16()
          await r.skip(2)
          await r.skip(4)
          const fps = await r.readUint32()
          const rest = size - Number(r.getPos() - codecPos)
          if (rest > 0 && rest < (1 << 24)) {
            track.extradata = await r.readBuffer(rest)
          }
          if (fps > 0) {
            track.framerate = { num: fps, den: 0x10000 }
            state.frameDuration = 1000 * 0x10000 / fps
          }
          keep = true
        }
      }
    }
    const consumed = Number(r.getPos() - codecPos)
    if (size > consumed) {
      await r.skip(size - consumed)
    }
    else if (size < consumed) {
      await r.seek(codecPos + BigInt(size))
    }
    return keep
  }

  private finishTrack(state: TrackState, duration: number, startTime: number) {
    const track = state.track
    if (track.type === 'audio') {
      if (track.codec === 'cook' && track.extradata && track.extradata.length >= 6 && track.channels) {
        // cook extradata: be32 version, be16 samples per frame (all channels)
        const samples = rb16(track.extradata, 4) / Math.min(track.channels, 2)
        if (samples > 0 && Number.isInteger(samples)) {
          track.frameSamples = samples
        }
      }
      else if (track.codec === 'aac') {
        track.frameSamples = 1024
      }
      else if (track.codec === 'atrac3') {
        track.frameSamples = 1024
      }
      else if (track.codec === 'ac3') {
        track.frameSamples = 1536
      }
      if (!track.frameSamples && track.bitrate && track.blockAlign && track.sampleRate) {
        track.frameSamples = Math.round(track.blockAlign * 8 / track.bitrate * track.sampleRate)
      }
      if (track.sampleRate > 0) {
        track.timeBase = { num: 1, den: track.sampleRate }
      }
    }
    track.duration = this.toTb(track, duration)
    track.startTime = this.toTb(track, startTime)
  }

  private toTb(track: RmTrack, ms: number) {
    return track.timeBase.den === 1000 ? ms : Math.round(ms * track.timeBase.den / 1000 / track.timeBase.num)
  }

  public async readHeader(): Promise<RmHeader> {
    const r = this.reader
    const metadata: Record<string, string> = {}
    this.fileSize = await r.fileSize()
    const magic = await r.readString(4)
    if (magic !== '.RMF') {
      throw new Error(magic === '.ra\xfd' ? 'old RealAudio files are not supported' : 'not a RealMedia file')
    }
    const headerSize = await r.readUint32()
    await r.skip(headerSize - 8)

    let dataOff = 0
    let indexOff = 0
    let flags = 0
    let streamDurationSet = false

    while (true) {
      const tagPos = r.getPos()
      const tag = await r.readString(4)
      const tagSize = await r.readUint32()
      await r.readUint16()
      if (tagSize < 10 && tag !== 'DATA') {
        throw new Error(`bad chunk ${tag}`)
      }
      if (tag === 'PROP') {
        await r.skip(20) // max/avg bit rate, max/avg packet size, packets
        this.duration = await r.readUint32()
        await r.readUint32() // preroll
        indexOff = await r.readUint32()
        dataOff = await r.readUint32()
        await r.readUint16() // streams
        flags = await r.readUint16()
      }
      else if (tag === 'CONT') {
        await this.readMetadata(true, metadata)
      }
      else if (tag === 'MDPR') {
        const id = await r.readUint16()
        await r.readUint32() // max bit rate
        const bitrate = await r.readUint32()
        await r.skip(8) // max/avg packet size
        const startTime = await r.readUint32()
        await r.readUint32() // preroll
        const duration = await r.readUint32()
        if (duration > 0) {
          streamDurationSet = true
        }
        await this.str8() // description
        const mime = await this.str8()
        const size = await r.readUint32()
        const codecPos = r.getPos()

        const states: TrackState[] = []
        const first = this.newState(id)
        first.track.bitrate = bitrate
        if (size >= 4 && (await r.readString(4)) === 'MLTI') {
          // multi-rate (SureStream): one MDPR per rate, ids id + (i << 16)
          const streams = await r.readUint16()
          await r.skip(2 * streams)
          const mdprs = await r.readUint16()
          for (let i = 0; i < mdprs; i++) {
            const state = i ? this.newState(id + (i << 16)) : first
            state.track.bitrate = bitrate
            const size2 = await r.readUint32()
            if (await this.readCodecData(state, size2, '', metadata)) {
              states.push(state)
            }
          }
          await r.seek(codecPos + BigInt(size))
        }
        else {
          await r.seek(codecPos)
          if (await this.readCodecData(first, size, mime, metadata)) {
            states.push(first)
          }
        }
        for (const state of states) {
          this.finishTrack(state, duration || this.duration, startTime)
          state.track.index = this.states.length
          this.states.push(state)
        }
        // the chunk may hold more than we read
        if (r.getPos() < tagPos + BigInt(tagSize)) {
          await r.seek(tagPos + BigInt(tagSize))
        }
      }
      else if (tag === 'DATA') {
        const packets = await r.readUint32()
        await r.readUint32() // next data header
        this.dataStart = r.getPos()
        this.dataEnd = tagSize > 18 ? tagPos + BigInt(tagSize) : this.fileSize
        if (this.fileSize > 0n && (this.dataEnd > this.fileSize || this.dataEnd <= this.dataStart)) {
          this.dataEnd = this.fileSize
        }
        void packets
        void flags
        break
      }
      else {
        await r.skip(tagSize - 10)
      }
    }
    if (!dataOff) {
      dataOff = Number(this.dataStart) - 18
    }
    void streamDurationSet

    this.videoState = this.states.find((s) => s.track.type === 'video') ?? null

    if (indexOff && this.options.useIndex !== false && this.fileSize && BigInt(indexOff) + 20n <= this.fileSize) {
      try {
        await this.readIndex(BigInt(indexOff))
      }
      catch (error) {
        // broken index: seeking falls back to searching
        this.states.forEach((s) => {
          s.keys.length = 0
          s.indexed = false
        })
      }
    }
    await r.seek(BigInt(dataOff) + 18n)

    for (const state of this.states) {
      if (!state.track.duration && this.duration) {
        state.track.duration = this.toTb(state.track, this.duration)
      }
    }

    return {
      tracks: this.tracks,
      duration: this.duration,
      metadata
    }
  }

  /** rm_read_index: INDX chunks, each a list of (timestamp, offset) keyframe entries for one stream. */
  private async readIndex(pos: bigint) {
    const r = this.reader
    await r.seek(pos)
    while (true) {
      if ((await r.readString(4)) !== 'INDX') {
        return
      }
      const size = await r.readUint32()
      if (size < 20) {
        return
      }
      await r.skip(2)
      const count = await r.readUint32()
      const streamId = await r.readUint16()
      const next = await r.readUint32()
      const state = this.states.find((s) => s.track.id === streamId)
      if (state && (this.fileSize - r.getPos()) / 14n >= BigInt(count)) {
        const entries: { pos: bigint, ts: number }[] = []
        for (let i = 0; i < count; i++) {
          await r.skip(2)
          const ts = await r.readUint32()
          const offset = await r.readUint32()
          await r.skip(4)
          if (BigInt(offset) >= this.dataStart && BigInt(offset) < this.dataEnd) {
            entries.push({ pos: BigInt(offset), ts })
          }
        }
        entries.sort((a, b) => (a.pos < b.pos ? -1 : a.pos > b.pos ? 1 : 0))
        state.keys = entries
        state.indexed = entries.length > 0
      }
      if (!next) {
        return
      }
      if (BigInt(next) + 20n > this.fileSize) {
        return
      }
      await r.seek(BigInt(next))
    }
  }

  private findState(id: number) {
    for (let i = 0; i < this.states.length; i++) {
      if (this.states[i].track.id === id) {
        return this.states[i]
      }
    }
    return null
  }

  /** rm_sync: the next packet header, skipping what does not look like one. null at the end of the data. */
  private async sync(): Promise<SyncResult | null> {
    const r = this.reader
    let state = 0xFFFFFFFF
    while (r.getPos() < this.dataEnd) {
      if (this.remainingLen > 0) {
        const st = this.findState(this.currentStream)
        if (st) {
          return { state: st, len: this.remainingLen, ts: NaN, flags: 0, pos: r.getPos() - 3n }
        }
        await r.skip(this.remainingLen)
        this.remainingLen = 0
        continue
      }
      state = ((state << 8) | await r.readUint8()) >>> 0
      if (state === INDX) {
        let len = await r.readUint32()
        await r.skip(2)
        const count = await r.readUint32()
        const expected = 20 + count * 14
        if (len === 20) {
          len = expected
        }
        if (len < 14) {
          continue
        }
        await r.skip(len - 14)
        state = 0xFFFFFFFF
        continue
      }
      else if (state === DATA) {
        // a second DATA chunk (or a broken file): its header is skipped byte by byte below
      }
      if (state > 0xFFFF || state <= 12) {
        continue
      }
      const pos = r.getPos() - 4n
      const len = state - 12
      state = 0xFFFFFFFF
      const num = await r.readUint16()
      const ts = await r.readUint32()
      const mlti = Math.max((await r.readUint8() >> 1) - 1, 0) << 16
      const flags = await r.readUint8()
      const st = this.findState(mlti + num)
      if (!st) {
        await r.skip(len)
        this.remainingLen = 0
        continue
      }
      return { state: st, len, ts, flags, pos }
    }
    return null
  }

  private async getNum(ref: { len: number }) {
    const n = (await this.reader.readUint16()) & 0x7FFF
    ref.len -= 2
    if (n >= 0x4000) {
      return n - 0x4000
    }
    const n1 = await this.reader.readUint16()
    ref.len -= 2
    return (n << 16) | n1
  }

  /**
   * rm_assemble_video_frame. Returns the frame when one is complete (data in the rv decoder layout, its container
   * timestamp and position) or null when more slices are needed / the data was bad.
   */
  private async assembleVideo(st: TrackState, length: number, ts: number, flags: number, pktPos: bigint)
    : Promise<{ data: Uint8Array, ts: number, pos: bigint, key: boolean } | null> {
    const r = this.reader
    const ref = { len: length }
    const hdr = await r.readUint8()
    ref.len--
    const type = hdr >> 6
    let seq = 0
    let picNum = 0
    let len2 = 0
    let pos = 0
    if (type !== 3) {
      seq = await r.readUint8()
      ref.len--
    }
    if (type !== 1) {
      len2 = await this.getNum(ref)
      pos = await this.getNum(ref)
      picNum = await r.readUint8()
      ref.len--
    }
    let len = ref.len
    if (len < 0) {
      return null
    }
    this.remainingLen = len
    if (type & 1) {
      // whole frame (1) or one of several frames in the packet (3)
      if (type === 3) {
        len = len2
        ts = pos
      }
      if (this.remainingLen < len) {
        return null
      }
      this.remainingLen -= len
      const data = new Uint8Array(len + 9)
      data[0] = 0
      wl32(data, 1, 1)
      wl32(data, 5, 0)
      data.set(await r.readBuffer(len), 9)
      return { data, ts, pos: pktPos, key: !!(flags & 2) }
    }

    // one slice of a frame
    if ((seq & 0x7F) === 1 || st.curPicNum !== picNum) {
      if (this.fileSize && BigInt(len2) > this.fileSize) {
        return null
      }
      st.slices = ((hdr & 0x3F) << 1) + 1
      st.videoBufSize = len2 + 8 * st.slices + 1
      st.videoBuf = new Uint8Array(st.videoBufSize)
      st.videoBufPos = 8 * st.slices + 1
      st.curSlice = 0
      st.curPicNum = picNum
      st.pktPos = pktPos
      st.frameKey = false
    }
    if (type === 2) {
      len = Math.min(len, pos)
    }
    if (++st.curSlice > st.slices) {
      return null
    }
    if (!st.videoBuf) {
      return null
    }
    const buf = st.videoBuf
    wl32(buf, 8 * st.curSlice - 7, 1)
    wl32(buf, 8 * st.curSlice - 3, st.videoBufPos - 8 * st.slices - 1)
    if (st.videoBufPos + len > st.videoBufSize) {
      return null
    }
    buf.set(await r.readBuffer(len), st.videoBufPos)
    st.videoBufPos += len
    this.remainingLen -= len
    if (flags & 2) {
      st.frameKey = true
    }

    if (type === 2 || st.videoBufPos === st.videoBufSize) {
      buf[0] = st.curSlice - 1
      if (st.slices !== st.curSlice) {
        buf.copyWithin(1 + 8 * st.curSlice, 1 + 8 * st.slices, st.videoBufPos)
      }
      const size = st.videoBufPos + 8 * (st.curSlice - st.slices)
      const out = { data: buf.subarray(0, size), ts, pos: st.pktPos, key: st.frameKey }
      st.videoBuf = null
      st.slices = 0
      return out
    }
    return null
  }

  /** rv34_parser: presentation time from the picture header; dts that only goes forward. */
  private videoTimes(st: TrackState, data: Uint8Array, ts: number) {
    const codec = st.track.codec
    let pts = ts
    let type = -1
    if ((codec === 'rv30' || codec === 'rv40') && data.length >= 13 + data[0] * 8) {
      const hdr = rb32(data, 9 + data[0] * 8)
      let pict: number
      if (codec === 'rv30') {
        type = (hdr >>> 27) & 3
        pict = (hdr >>> 7) & 0x1FFF
      }
      else {
        type = (hdr >>> 29) & 3
        pict = (hdr >>> 6) & 0x1FFF
      }
      if (type !== 3 && !isNaN(ts)) {
        st.keyDts = ts
        st.keyPts = pict
      }
      else if (!isNaN(st.keyDts)) {
        pts = type !== 3
          ? st.keyDts + ((pict - st.keyPts) & 0x1FFF)
          : st.keyDts - ((st.keyPts - pict) & 0x1FFF)
      }
    }
    let dts: number
    if (type === 3) {
      dts = pts
    }
    else {
      dts = isNaN(st.lastRefPts) ? pts - Math.round(st.frameDuration) : st.lastRefPts
      if (!isNaN(pts)) {
        st.lastRefPts = pts
      }
    }
    return { pts, dts, intra: type === 0 || type === 1, bframe: type === 3 }
  }

  private rememberKey(st: TrackState, pos: bigint, ts: number) {
    const keys = st.keys
    if (isNaN(ts)) {
      return
    }
    const last = keys[keys.length - 1]
    if (!last || last.pos < pos) {
      keys.push({ pos, ts })
      return
    }
    // binary search insert, no duplicates
    let lo = 0
    let hi = keys.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (keys[mid].pos < pos) {
        lo = mid + 1
      }
      else {
        hi = mid
      }
    }
    if (keys[lo]?.pos !== pos) {
      keys.splice(lo, 0, { pos, ts })
    }
  }

  /** Frame k of a super block (or of a packet) stamped ms: its pts is the stamp plus k frames. */
  private pushAudio(st: TrackState, data: Uint8Array, ms: number, k: number, pos: bigint) {
    const track = st.track
    // audio time base is 1/sampleRate whenever the sample rate is known (finishTrack), so frames add up exactly
    const frame = track.timeBase.den === 1000 ? 0 : track.frameSamples
    const pts = isNaN(ms) ? NaN : this.toTb(track, ms) + k * frame
    this.queue.push({
      track,
      data,
      pts,
      dts: pts,
      duration: frame,
      key: true,
      pos
    })
  }

  /** ff_rm_parse_packet for one packet: queues what comes out of it (maybe nothing yet). */
  private async parsePacket(sync: SyncResult) {
    const r = this.reader
    const st = sync.state
    const track = st.track
    const { len, flags, pos } = sync
    let ts = sync.ts

    if (track.type === 'video') {
      this.currentStream = track.id
      if (this.videoState === st && (flags & 2)) {
        // first slice of a keyframe: an entry of the seek index (rm_read_packet does the same)
        const hdr = await r.readUint8()
        let seq = 1
        if (!(hdr & 0x40)) {
          seq = await r.readUint8()
          await r.seek(r.getPos() - 2n)
        }
        else {
          await r.seek(r.getPos() - 1n)
        }
        if ((seq & 0x7F) === 1 && !st.indexed) {
          this.rememberKey(st, pos, ts)
        }
      }
      const frame = await this.assembleVideo(st, len, ts, flags, pos)
      if (!frame) {
        return
      }
      const times = this.videoTimes(st, frame.data, frame.ts)
      const key = frame.key || times.intra
      if (st.waitVideoKey) {
        if (!key) {
          return
        }
        st.waitVideoKey = false
      }
      if (times.bframe) {
        if (st.refsSinceSeek < 2) {
          return
        }
      }
      else if (st.refsSinceSeek < 2) {
        st.refsSinceSeek++
      }
      this.queue.push({
        track,
        data: frame.data,
        pts: times.pts,
        dts: times.dts,
        duration: Math.round(st.frameDuration),
        key,
        pos: frame.pos
      })
      return
    }

    // audio
    if (st.deint === Deint.GENR || st.deint === Deint.INT4 || st.deint === Deint.SIPR) {
      const sps = st.subPacketSize
      const cfs = st.codedFrameSize
      const h = st.subPacketH
      const w = st.audioFrameSize
      const buf = st.audioBuf!
      if (flags & 2) {
        st.subPacketCnt = 0
        st.waitAudioKey = false
      }
      if (st.waitAudioKey) {
        await r.skip(len)
        return
      }
      const y = st.subPacketCnt
      if (!y) {
        st.audioTimestamp = ts
        st.audioPos = pos
      }
      const readInto = async (offset: number, n: number) => {
        buf.set(await r.readBuffer(n), offset)
      }
      switch (st.deint) {
        case Deint.INT4:
          for (let x = 0; x < (h >> 1); x++) {
            await readInto(x * 2 * w + y * cfs, cfs)
          }
          break
        case Deint.GENR:
          for (let x = 0; x < w / sps; x++) {
            await readInto(sps * (h * x + ((h + 1) >> 1) * (y & 1) + (y >> 1)), sps)
          }
          break
        case Deint.SIPR:
          await readInto(y * w, w)
          break
      }
      if (++st.subPacketCnt < h) {
        return
      }
      if (st.deint === Deint.SIPR) {
        reorderSipr(buf, h, w)
      }
      st.subPacketCnt = 0
      const count = Math.floor(h * w / track.blockAlign)
      for (let k = 0; k < count; k++) {
        this.pushAudio(st, buf.slice(track.blockAlign * k, track.blockAlign * (k + 1)), st.audioTimestamp, k, st.audioPos)
      }
      return
    }
    if (st.deint === Deint.VBRF || st.deint === Deint.VBRS) {
      const count = ((await r.readUint16()) & 0xf0) >> 4
      if (!count) {
        return
      }
      const lengths: number[] = []
      for (let x = 0; x < count; x++) {
        lengths.push(await r.readUint16())
      }
      for (let k = 0; k < count; k++) {
        this.pushAudio(st, await r.readBuffer(lengths[k]), ts, k, pos)
      }
      return
    }
    const data = await r.readBuffer(len)
    if (st.swapBytes) {
      for (let j = 0; j + 1 < data.length; j += 2) {
        const t = data[j]
        data[j] = data[j + 1]
        data[j + 1] = t
      }
    }
    this.pushAudio(st, data, ts, 0, pos)
  }

  /** Next packet, or null at the end of the data. Throws what the reader throws (end of file, abort...). */
  public async readPacket(): Promise<RmPacket | null> {
    while (!this.queue.length) {
      const sync = await this.sync()
      if (!sync) {
        return null
      }
      await this.parsePacket(sync)
    }
    return this.queue.shift()!
  }

  private resetState() {
    this.remainingLen = 0
    this.queue.length = 0
    for (const st of this.states) {
      st.videoBuf = null
      st.slices = 0
      st.curSlice = 0
      st.curPicNum = -1
      st.keyDts = NaN
      st.lastRefPts = NaN
      st.subPacketCnt = 0
      st.audioTimestamp = NaN
      st.waitAudioKey = !!st.audioBuf
      st.waitVideoKey = st.track.type === 'video'
      st.refsSinceSeek = 0
    }
  }

  /** Byte seek (AVSeekFlags.BYTE): continue from the first packet at or after pos. */
  public async seekByte(pos: bigint) {
    this.resetState()
    await this.reader.seek(pos < this.dataStart ? this.dataStart : pos)
  }

  /** A packet header at pos that the next one confirms (or that ends the data). */
  private async headerAt(pos: bigint): Promise<{ len: number, st: TrackState | null, ts: number, flags: number } | null> {
    const r = this.reader
    if (pos + 12n > this.dataEnd) {
      return null
    }
    await r.seek(pos)
    const version = await r.readUint16()
    const size = await r.readUint16()
    if (version !== 0 || size <= 12) {
      return null
    }
    const num = await r.readUint16()
    const ts = await r.readUint32()
    const mlti = Math.max((await r.readUint8() >> 1) - 1, 0) << 16
    const flags = await r.readUint8()
    return { len: size - 12, st: this.findState(mlti + num), ts, flags }
  }

  /**
   * Resync at an arbitrary position: the first packet header at or after `from` that the next header confirms (two
   * headers in a row, both of known streams), or that ends the data. null when none before `limit`.
   */
  private async resync(from: bigint, limit: bigint): Promise<bigint | null> {
    const r = this.reader
    let pos = from < this.dataStart ? this.dataStart : from
    let window: Uint8Array = new Uint8Array(0)
    let windowPos = pos
    while (pos < limit && pos + 12n <= this.dataEnd) {
      if (pos + 12n > windowPos + BigInt(window.length)) {
        await r.seek(pos)
        const n = Number(this.dataEnd - pos < 65536n ? this.dataEnd - pos : 65536n)
        window = await r.readBuffer(n)
        windowPos = pos
      }
      const o = Number(pos - windowPos)
      const size = rb16(window, o + 2)
      if (window[o] === 0 && window[o + 1] === 0 && size > 12) {
        const mlti = Math.max((window[o + 10] >> 1) - 1, 0) << 16
        if (this.findState(mlti + rb16(window, o + 4))) {
          const next = pos + BigInt(size)
          if (next + 12n > this.dataEnd) {
            return pos
          }
          const header = await this.headerAt(next)
          if (header?.st) {
            return pos
          }
        }
      }
      pos++
    }
    return null
  }

  /**
   * Walk packets of the data from `from` (resyncing first) and look at the keyframes of `st` (each is added to the
   * seek index): `before` is the last one with timestamp <= ts, `after` the first one past it, where the walk stops.
   * With `first`, stops at the first keyframe whatever its timestamp (it comes back as `after` if > ts).
   */
  private async scan(st: TrackState, from: bigint, limit: bigint, ts: number, first: boolean) {
    const r = this.reader
    let before: { pos: bigint, ts: number } | null = null
    let after: { pos: bigint, ts: number } | null = null
    let pos = await this.resync(from, limit)
    while (pos !== null && pos < limit && pos + 12n <= this.dataEnd) {
      const header = await this.headerAt(pos)
      if (!header) {
        // lost the thread (damaged data): find the next packet
        pos = await this.resync(pos + 1n, limit)
        continue
      }
      if (header.st && (header.flags & 2)) {
        let seq = 1
        if (header.st.track.type === 'video') {
          const hdr = await r.readUint8()
          if (!(hdr & 0x40)) {
            seq = await r.readUint8()
          }
        }
        if ((seq & 0x7F) === 1) {
          // every stream's keyframes go to the index: the audio search after the video one starts from them
          if (!header.st.indexed) {
            this.rememberKey(header.st, pos, header.ts)
          }
        }
        if ((seq & 0x7F) === 1 && header.st === st) {
          if (header.ts > ts) {
            after = { pos, ts: header.ts }
            break
          }
          before = { pos, ts: header.ts }
          if (first) {
            break
          }
        }
      }
      pos += BigInt(header.len + 12)
    }
    return { before, after }
  }

  /** Keyframe of `st` with the greatest timestamp <= ts (ms). */
  private async locate(st: TrackState, ts: number): Promise<{ pos: bigint, ts: number } | null> {
    if (st.indexed) {
      // the file's own index lists every keyframe
      let found: { pos: bigint, ts: number } | null = null
      for (const key of st.keys) {
        if (key.ts <= ts && (!found || key.ts >= found.ts)) {
          found = key
        }
      }
      return found ?? st.keys[0]
    }
    // bounds from the keyframes already known (index, playback, earlier searches)
    let lo = { pos: this.dataStart, ts: 0 }
    let hi = { pos: this.dataEnd, ts: Math.max(this.duration, ts + 1) }
    let best: { pos: bigint, ts: number } | null = null
    for (const key of st.keys) {
      if (key.ts <= ts) {
        if (key.pos >= lo.pos) {
          lo = key
          best = key
        }
      }
      else if (key.pos < hi.pos) {
        hi = key
      }
    }
    // interpolation search while the gap is large: each round lands on a keyframe and moves one bound
    for (let i = 0; i < 24 && hi.pos - lo.pos > 262144n; i++) {
      const span = hi.ts - lo.ts
      const ratio = span > 0 ? Math.min(Math.max((ts - lo.ts) / span, 0), 1) : 0.5
      // aim a little early: landing after the target costs another round
      let guess = lo.pos + BigInt(Math.floor(Number(hi.pos - lo.pos) * ratio)) - 65536n
      if (guess <= lo.pos) {
        // the target is right after lo: walk from there
        break
      }
      const { before, after } = await this.scan(st, guess, hi.pos, ts, true)
      if (before) {
        lo = before
        best = before
        if (before.ts === ts) {
          return best
        }
      }
      else {
        // nothing <= ts from guess on: the answer is before guess
        hi = { pos: guess, ts: after ? after.ts : hi.ts }
      }
    }
    // the rest, one packet after another
    const { before } = await this.scan(st, lo.pos, this.dataEnd, ts, false)
    return before ?? best ?? (ts <= 0 ? null : st.keys[0] ?? null)
  }

  /**
   * Seek to the video keyframe at or before ts (ms), or for audio-only files to the super block at or before it.
   * Returns the keyframe's timestamp (ms), or NaN if nothing was found.
   */
  public async seekTo(ts: number): Promise<number> {
    const main = this.videoState ?? this.states[0]
    if (!main) {
      return NaN
    }
    const key = ts <= 0 ? { pos: this.dataStart, ts: 0 } : await this.locate(main, ts)
    if (!key) {
      return NaN
    }
    let pos = key.pos
    // audio interleaved in super blocks: start at the one that covers the keyframe, so the sound starts with the
    // picture and not up to a super block (about 2 s) later
    for (const st of this.states) {
      if (st !== main && st.audioBuf && key.pos > this.dataStart) {
        const audioKey = await this.locate(st, key.ts)
        if (audioKey && audioKey.pos < pos && key.ts - audioKey.ts < 10000) {
          pos = audioKey.pos
        }
      }
    }
    this.resetState()
    await this.reader.seek(pos)
    return key.ts
  }
}
