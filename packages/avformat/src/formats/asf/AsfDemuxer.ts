/*
 * libmedia ASF (.asf / .wmv / .wma) demuxer core
 *
 * Written for StellaPlay after the ASF specification (revision 01.20.05) and FFmpeg's libavformat/asfdec_f.c (LGPL-2.1+).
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
 * Plain TypeScript, no cheap/libmedia structures: IAsfFormat maps what this returns onto AVStream / AVPacket, and the
 * test harness (build/stellaplay/asf-check) runs it in Node against FFmpeg's framemd5.
 *
 * - The file is a header followed by data packets of a fixed size, each with pieces of media objects (a video frame, a
 *   block of audio). Objects split across packets are put back together; one that lost a piece is dropped.
 * - Times are in milliseconds, without the preroll.
 * - Seeking uses the Simple Index Object when there is one; otherwise it searches the data packets by time and goes back
 *   to the keyframe before. Reading resumes early enough for the audio of the target time.
 * - Files protected by DRM are refused (AsfProtectedError).
 */

export interface AsfReader {
  readBuffer(length: number): Promise<Uint8Array>
  seek(pos: bigint): Promise<void>
  getPos(): bigint
  fileSize(): Promise<bigint>
}

export interface AsfTrack {
  /** Position among the tracks this demuxer exposes (IAsfFormat creates streams in this order). */
  index: number
  /** ASF stream number (1-127). */
  id: number
  type: 'video' | 'audio'
  /** Video: FourCC of the BITMAPINFOHEADER; audio: format tag of the WAVEFORMATEX (that of the sub-format if extensible). */
  codecTag: number
  /** What follows the BITMAPINFOHEADER / WAVEFORMATEX: the decoders need it. */
  extradata: Uint8Array | null
  bitrate: number
  /** Milliseconds, 0 when unknown. */
  duration: number
  /** RFC 1766 tag ('pt-br'), empty when unknown. */
  language: string
  width: number
  height: number
  /** Pixel aspect ratio, 0/1 when unknown. */
  aspect: { num: number, den: number }
  /** Average time per frame in 100 ns units, 0 when unknown. */
  frameTime: number
  sampleRate: number
  channels: number
  blockAlign: number
  bitsPerSample: number
}

export interface AsfPacket {
  track: AsfTrack
  data: Uint8Array
  /**
   * Milliseconds, preroll discounted. ASF has one time per media object and writes them ascending in file order, also
   * with B-frames: for a codec that reorders frames it is the decoding time.
   */
  time: number
  key: boolean
  /** File position of the data packet the object starts in. */
  pos: bigint
}

export interface AsfHeader {
  tracks: AsfTrack[]
  /** Milliseconds, 0 when unknown. */
  duration: number
  metadata: Record<string, string>
}

export interface AsfDemuxerOptions {
  /** Use the Simple Index Object when the file has one (default true; false is for testing the search). */
  useIndex?: boolean
}

/** The file is protected (DRM): it cannot be played and this demuxer does not try to. */
export class AsfProtectedError extends Error {
  constructor(what: string) {
    super(`the file is protected by DRM (${what})`)
    this.name = 'AsfProtectedError'
  }
}

/** GUIDs as in the file (hex of the 16 bytes in order). */
const enum Guid {
  HEADER = '3026b2758e66cf11a6d900aa0062ce6c',
  DATA = '3626b2758e66cf11a6d900aa0062ce6c',
  FILE_PROPERTIES = 'a1dcab8c47a9cf118ee400c00c205365',
  STREAM_PROPERTIES = '9107dcb7b7a9cf118ee600c00c205365',
  HEADER_EXTENSION = 'b503bf5f2ea9cf118ee300c00c205365',
  EXT_STREAM_PROPERTIES = 'cba5e61472c632438399a96952065b5a',
  CONTENT_DESCRIPTION = '3326b2758e66cf11a6d900aa0062ce6c',
  EXT_CONTENT_DESCRIPTION = '40a4d0d207e3d21197f000a0c95ea850',
  METADATA = 'eacbf8c5af5b77488467aa8c44fa4cca',
  METADATA_LIBRARY = '941c23449894d149a1411d134e457054',
  LANGUAGE_LIST = 'a946437ce0effc4bb229393ede415c85',
  CONTENT_ENCRYPTION = 'fbb3112223bdd211b4b700a0c955fc6e',
  EXT_CONTENT_ENCRYPTION = '14e68a292226174cb935dae07ee9289c',
  ADVANCED_CONTENT_ENCRYPTION = '338505438169e6499b74ad12cb86d58c',
  SIMPLE_INDEX = '90080033b1e5cf1189f400a0c90349cb',
  AUDIO = '409e69f84d5bcf11a8fd00805f5c442b',
  VIDEO = 'c0ef19bc4d5bcf11a8fd00805f5c442b'
}

const PROTECTION: Record<string, string> = {
  [Guid.CONTENT_ENCRYPTION]: 'Windows Media DRM',
  [Guid.EXT_CONTENT_ENCRYPTION]: 'Windows Media DRM, extended',
  [Guid.ADVANCED_CONTENT_ENCRYPTION]: 'PlayReady / Windows Media DRM, advanced'
}

const WAVE_FORMAT_EXTENSIBLE = 0xfffe
/** Header objects larger than this are not believed (cover art fits). */
const MAX_HEADER = 64 * 1024 * 1024
const MAX_OBJECT = 1 << 24
/** Bytes read at a time while searching. */
const SCAN_BYTES = 256 * 1024
/** How far back from a keyframe the audio of the seek target is looked for. */
const MAX_AUDIO_LEAD = 4 * 1024 * 1024

function rl16(b: Uint8Array, o: number) {
  return b[o] | (b[o + 1] << 8)
}

function rl32(b: Uint8Array, o: number) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0
}

/** 64-bit value as a number: sizes and times of real files are far below 2^53. */
function rl64(b: Uint8Array, o: number) {
  return rl32(b, o) + rl32(b, o + 4) * 4294967296
}

function guid(b: Uint8Array, o: number) {
  let s = ''
  for (let i = 0; i < 16; i++) {
    s += (b[o + i] < 16 ? '0' : '') + b[o + i].toString(16)
  }
  return s
}

function utf16(b: Uint8Array, o: number, bytes: number) {
  let s = ''
  for (let i = o; i + 1 < Math.min(o + bytes, b.length); i += 2) {
    const c = rl16(b, i)
    if (!c) {
      break
    }
    s += String.fromCharCode(c)
  }
  return s
}

interface TrackState {
  track: AsfTrack
  /** Audio spread (error concealment that shuffles the chunks of an object): 1 or less is none. */
  span: number
  spreadPacketSize: number
  spreadChunkSize: number
  // media object being put together
  buf: Uint8Array | null
  number: number
  filled: number
  time: number
  key: boolean
  pos: bigint
  /** After a seek: drop video until a keyframe at or after this time. */
  waitKeyTime: number
}

/** A piece of a media object inside a data packet. */
interface Payload {
  st: TrackState
  key: boolean
  number: number
  offset: number
  objectSize: number
  time: number
  /** Where the bytes are in the parsed buffer. */
  start: number
  size: number
}

/** The first payload of a media object, found while searching. */
interface ObjectStart {
  st: TrackState
  time: number
  key: boolean
  packet: number
}

interface Key {
  packet: number
  time: number
}

export class AsfDemuxer {

  private reader: AsfReader
  private options: AsfDemuxerOptions
  private states: TrackState[] = []
  private byId = new Map<number, TrackState>()
  private queue: AsfPacket[] = []
  private preroll = 0
  private packetSize = 0
  private broadcast = false
  private playTime = 0
  private declaredSize = 0
  private dataStart = 0n
  private dataEnd = 0n
  /** Next data packet to read. */
  private pos = 0n
  private fileSize = 0n
  private duration = 0
  /** Every data packet read so far starts with error correction data (82 00 00): allows a resync. */
  private hasEcc = false
  private indexRead = false
  /** Simple Index of the main video stream: packet number per interval. */
  private index: { interval: number, packets: Uint32Array } | null = null
  /** Keyframes of the main stream seen while playing or searching, ascending. */
  private keys: Key[] = []

  constructor(reader: AsfReader, options: AsfDemuxerOptions = {}) {
    this.reader = reader
    this.options = options
  }

  public get tracks() {
    return this.states.map((s) => s.track)
  }

  // ---- header

  private parseFileProperties(b: Uint8Array, o: number) {
    this.declaredSize = rl64(b, o + 16)
    this.playTime = rl64(b, o + 40) / 10000
    // the spec has 64 bits of preroll, but some writers leave garbage in the high half (FFmpeg ignores it too)
    this.preroll = rl32(b, o + 56)
    this.broadcast = !!(rl32(b, o + 64) & 1)
    this.packetSize = rl32(b, o + 72)
  }

  private parseStreamProperties(b: Uint8Array, o: number, end: number) {
    const type = guid(b, o)
    const specificSize = rl32(b, o + 40)
    const correctionSize = rl32(b, o + 44)
    const flags = rl16(b, o + 48)
    const id = flags & 0x7f
    const p = o + 54
    const correction = p + specificSize
    if (flags & 0x8000) {
      throw new AsfProtectedError(`stream ${id} is encrypted`)
    }
    if (correction > end || !id || this.byId.has(id)) {
      return
    }
    const track: AsfTrack = {
      index: this.states.length,
      id,
      type: 'video',
      codecTag: 0,
      extradata: null,
      bitrate: 0,
      duration: 0,
      language: '',
      width: 0,
      height: 0,
      aspect: { num: 0, den: 1 },
      frameTime: 0,
      sampleRate: 0,
      channels: 0,
      blockAlign: 0,
      bitsPerSample: 0
    }
    const st: TrackState = {
      track,
      span: 0,
      spreadPacketSize: 0,
      spreadChunkSize: 0,
      buf: null,
      number: -1,
      filled: 0,
      time: 0,
      key: false,
      pos: 0n,
      waitKeyTime: NaN
    }
    if (type === Guid.VIDEO && specificSize >= 51) {
      // width, height, a reserved byte and the size of the BITMAPINFOHEADER that follows
      const bmp = p + 11
      const bmpSize = rl32(b, bmp)
      track.width = rl32(b, bmp + 4)
      track.height = rl32(b, bmp + 8)
      if (track.height > 0x7fffffff) {
        track.height = 4294967296 - track.height
      }
      track.bitsPerSample = rl16(b, bmp + 14)
      track.codecTag = rl32(b, bmp + 16)
      if (bmpSize > 40) {
        track.extradata = b.slice(bmp + 40, Math.min(bmp + bmpSize, correction))
      }
    }
    else if (type === Guid.AUDIO && specificSize >= 14) {
      track.type = 'audio'
      track.codecTag = rl16(b, p)
      track.channels = rl16(b, p + 2)
      track.sampleRate = rl32(b, p + 4)
      track.bitrate = rl32(b, p + 8) * 8
      track.blockAlign = rl16(b, p + 12)
      track.bitsPerSample = specificSize >= 16 ? rl16(b, p + 14) : 8
      if (specificSize >= 18) {
        let extra = p + 18
        const extraEnd = Math.min(extra + rl16(b, p + 16), correction)
        if (track.codecTag === WAVE_FORMAT_EXTENSIBLE && extraEnd - extra >= 22) {
          // valid bits, channel mask, sub-format GUID (its first bytes are the plain format tag)
          track.codecTag = rl16(b, extra + 6)
          extra += 22
        }
        if (extraEnd > extra) {
          track.extradata = b.slice(extra, extraEnd)
        }
      }
      if (correctionSize >= 5 && correction + 5 <= end) {
        st.span = b[correction]
        st.spreadPacketSize = rl16(b, correction + 1)
        st.spreadChunkSize = rl16(b, correction + 3)
        if (!st.spreadChunkSize
          || st.spreadPacketSize / st.spreadChunkSize <= 1
          || st.spreadPacketSize % st.spreadChunkSize
        ) {
          st.span = 0
        }
      }
    }
    else {
      // commands, images, files: nothing to play
      return
    }
    this.states.push(st)
    this.byId.set(id, st)
  }

  private parseDescriptors(b: Uint8Array, o: number, end: number, perStream: boolean, header: HeaderExtras) {
    const count = rl16(b, o)
    o += 2
    for (let i = 0; i < count && o + (perStream ? 12 : 6) <= end; i++) {
      let stream = 0
      let nameLen: number
      let type: number
      let size: number
      let name: string
      if (perStream) {
        stream = rl16(b, o + 2)
        nameLen = rl16(b, o + 4)
        type = rl16(b, o + 6)
        size = rl32(b, o + 8)
        name = utf16(b, o + 12, nameLen)
        o += 12 + nameLen
      }
      else {
        nameLen = rl16(b, o)
        // old lavf wrote the length without the last byte
        nameLen += nameLen & 1
        name = utf16(b, o + 2, nameLen)
        type = rl16(b, o + 2 + nameLen)
        size = rl16(b, o + 4 + nameLen)
        if (type === 0) {
          size += size & 1
        }
        o += 6 + nameLen
      }
      if (o + size > end) {
        return
      }
      if (type === 0) {
        const value = utf16(b, o, size)
        if (value && !name.startsWith('xmp')) {
          header.metadata[name] = value
        }
      }
      else if (type >= 2 && type <= 5 && (name === 'AspectRatioX' || name === 'AspectRatioY')) {
        // BOOL, DWORD, QWORD, WORD
        const value = size >= 4 ? rl32(b, o) : rl16(b, o)
        const aspect = header.aspects.get(stream) ?? { num: 0, den: 0 }
        aspect[name === 'AspectRatioX' ? 'num' : 'den'] = value
        header.aspects.set(stream, aspect)
      }
      o += size
    }
  }

  /** The objects between o and end (the header's, or the ones in the header extension). */
  private parseObjects(b: Uint8Array, o: number, end: number, header: HeaderExtras) {
    while (o + 24 <= end) {
      const id = guid(b, o)
      const size = rl64(b, o + 16)
      if (size < 24) {
        return
      }
      const body = o + 24
      const next = o + size
      const last = Math.min(next, end)
      const room = last - body
      if (PROTECTION[id]) {
        throw new AsfProtectedError(PROTECTION[id])
      }
      if (id === Guid.FILE_PROPERTIES && room >= 80) {
        this.parseFileProperties(b, body)
      }
      else if (id === Guid.STREAM_PROPERTIES && room >= 54) {
        this.parseStreamProperties(b, body, last)
      }
      else if (id === Guid.HEADER_EXTENSION && room >= 22) {
        this.parseObjects(b, body + 22, last, header)
      }
      else if (id === Guid.EXT_STREAM_PROPERTIES && room >= 64) {
        const stream = rl16(b, body + 48)
        header.streams.set(stream, {
          bitrate: rl32(b, body + 16),
          language: rl16(b, body + 50),
          frameTime: rl64(b, body + 52)
        })
        const names = rl16(b, body + 60)
        const extensions = rl16(b, body + 62)
        let p = body + 64
        for (let i = 0; i < names && p + 4 <= last; i++) {
          p += 4 + rl16(b, p + 2)
        }
        for (let i = 0; i < extensions && p + 22 <= last; i++) {
          p += 22 + rl32(b, p + 18)
        }
        // an optional Stream Properties Object, for streams not listed in the main header
        this.parseObjects(b, p, last, header)
      }
      else if (id === Guid.LANGUAGE_LIST && room >= 2) {
        const count = rl16(b, body)
        let p = body + 2
        for (let i = 0; i < count && p < last; i++) {
          header.languages.push(utf16(b, p + 1, b[p]))
          p += 1 + b[p]
        }
      }
      else if (id === Guid.CONTENT_DESCRIPTION && room >= 10) {
        let p = body + 10
        ;['title', 'author', 'copyright', 'comment'].forEach((key, i) => {
          const length = rl16(b, body + i * 2)
          const value = utf16(b, p, Math.min(length, Math.max(last - p, 0)))
          if (value) {
            header.metadata[key] = value
          }
          p += length
        })
      }
      else if (id === Guid.EXT_CONTENT_DESCRIPTION && room >= 2) {
        this.parseDescriptors(b, body, last, false, header)
      }
      else if ((id === Guid.METADATA || id === Guid.METADATA_LIBRARY) && room >= 2) {
        this.parseDescriptors(b, body, last, true, header)
      }
      o = next
    }
  }

  /** Reads the header and leaves the reader at the first data packet. Throws AsfProtectedError for DRM files. */
  public async readHeader(): Promise<AsfHeader> {
    const r = this.reader
    const start = r.getPos()
    this.fileSize = await r.fileSize()
    const head = await r.readBuffer(30)
    if (guid(head, 0) !== Guid.HEADER) {
      throw new Error('not an ASF file')
    }
    const headerSize = rl64(head, 16)
    if (headerSize < 30 || headerSize > MAX_HEADER) {
      throw new Error(`bad header size ${headerSize}`)
    }
    const extras: HeaderExtras = { metadata: {}, languages: [], aspects: new Map(), streams: new Map() }
    const body = await r.readBuffer(headerSize - 30)
    this.parseObjects(body, 0, body.length, extras)

    // the Data Object follows (other objects in between are allowed by some writers)
    let at = start + BigInt(headerSize)
    while (true) {
      const object = await r.readBuffer(24)
      const id = guid(object, 0)
      const size = rl64(object, 16)
      if (id === Guid.DATA) {
        // file id, packet count, reserved
        await r.readBuffer(26)
        this.dataStart = at + 50n
        this.dataEnd = !this.broadcast && size >= 100 ? at + BigInt(size) : 0n
        break
      }
      if (size < 24) {
        throw new Error('no data in the file')
      }
      at += BigInt(size)
      await r.seek(at)
    }
    if (!this.packetSize || this.packetSize >= 1 << 29) {
      throw new Error(`bad packet size ${this.packetSize}`)
    }
    if (this.fileSize > 0n && (!this.dataEnd || this.dataEnd > this.fileSize)) {
      this.dataEnd = this.fileSize
    }
    this.pos = this.dataStart

    // like FFmpeg, the declared duration only counts when the file is about as long as it says (not cut, not a capture)
    const actual = Number(this.fileSize)
    const trusted = !this.broadcast && this.playTime > this.preroll && (actual <= 0
      || !this.declaredSize
      || Math.abs(actual - this.declaredSize) < Math.min(actual, this.declaredSize) / 20)
    if (trusted) {
      this.duration = Math.round(this.playTime - this.preroll)
    }
    else if (this.fileSize > 0n && this.states.length) {
      this.duration = await this.measureDuration()
      await r.seek(this.dataStart)
    }

    for (const { track } of this.states) {
      const more = extras.streams.get(track.id)
      track.duration = this.duration
      if (more) {
        track.bitrate ||= more.bitrate
        track.frameTime = more.frameTime
        track.language = (extras.languages[more.language] ?? '').toLowerCase()
      }
      const aspect = extras.aspects.get(track.id) ?? extras.aspects.get(0)
      if (track.type === 'video' && aspect?.num && aspect.den) {
        track.aspect = aspect
      }
    }
    return { tracks: this.tracks, duration: this.duration, metadata: extras.metadata }
  }

  // ---- data packets

  /**
   * Payloads of the data packet at `start`. Returns null when the packet makes no sense; a packet broken halfway gives
   * the payloads before the damage.
   */
  private parsePacket(b: Uint8Array, start: number, length: number): Payload[] | null {
    const limit = start + length
    let p = start
    if (length < 12) {
      return null
    }
    /** Field whose size (0, 1, 2 or 4 bytes) is given by two bits. */
    const field = (bits: number, value: number) => {
      switch (bits & 3) {
        case 1:
          p += 1
          return p <= limit ? b[p - 1] : NaN
        case 2:
          p += 2
          return p <= limit ? rl16(b, p - 2) : NaN
        case 3:
          p += 4
          return p <= limit ? rl32(b, p - 4) : NaN
      }
      return value
    }
    if (b[p] & 0x80) {
      if (b[p] & 0x60) {
        return null
      }
      p += 1 + (b[p] & 0x0f)
    }
    const flags = b[p++]
    const property = b[p++]
    const packetLength = field(flags >> 5, length)
    field(flags >> 1, 0) // sequence
    const padding = field(flags >> 3, 0)
    p += 6 // send time, duration
    if (!(packetLength > 0) || !(padding < packetLength) || p > limit) {
      return null
    }
    const paddedEnd = Math.min(start + packetLength, limit)
    let end = start + packetLength - padding
    let count = 1
    let lengthBits = 0
    const multiple = !!(flags & 1)
    if (multiple) {
      count = b[p] & 0x3f
      lengthBits = b[p++] >> 6
    }
    if (p > end) {
      return null
    }

    const payloads: Payload[] = []
    for (let i = 0; i < count && p < end; i++) {
      const id = b[p++]
      const number = field(property >> 4, 0)
      let offset = field(property >> 2, 0)
      const replicated = field(property, 0)
      let objectSize = 0
      let time = 0
      let delta = 0
      if (replicated >= 8) {
        if (p + replicated > limit) {
          break
        }
        objectSize = rl32(b, p)
        time = rl32(b, p + 4)
        p += replicated
      }
      else if (replicated === 1) {
        // compressed payload: whole small objects, `offset` is the time of the first one
        time = offset
        offset = 0
        delta = b[p++]
      }
      else if (replicated !== 0) {
        break
      }
      const size = multiple ? field(lengthBits, 0) : end - p
      if (!(size >= 0) || p + size > paddedEnd) {
        // a payload may run into what was declared as padding, not past the packet
        break
      }
      end = Math.max(end, p + size)
      const st = this.byId.get(id & 0x7f)
      const next = p + size
      if (st && size) {
        const key = !!(id & 0x80) || st.track.type === 'audio'
        if (replicated === 1) {
          for (let k = 0; p < next; k++) {
            const length = b[p++]
            if (p + length > next) {
              break
            }
            if (length) {
              payloads.push({
                st, key, number: (number + k) & 0xff, offset: 0, objectSize: length,
                time: time + k * delta - this.preroll, start: p, size: length
              })
            }
            p += length
          }
        }
        else if (replicated && objectSize > 0 && objectSize < MAX_OBJECT && offset + size <= objectSize) {
          payloads.push({ st, key, number, offset, objectSize, time: time - this.preroll, start: p, size })
        }
        else if (!replicated && st.buf) {
          // no replicated data: the rest of the object in progress
          payloads.push({ st, key, number, offset, objectSize: st.buf.length, time: st.time, start: p, size })
        }
      }
      p = next
    }
    return payloads
  }

  /** Undo the audio spread: the chunks of `span` packets were written column by column. */
  private despread(st: TrackState, data: Uint8Array) {
    const { span, spreadPacketSize, spreadChunkSize } = st
    if (span <= 1 || data.length !== span * spreadPacketSize) {
      return data
    }
    const out = new Uint8Array(data.length)
    const chunks = data.length / spreadChunkSize
    const perPacket = spreadPacketSize / spreadChunkSize
    for (let i = 0; i < chunks; i++) {
      const from = (Math.floor(i / span) + (i % span) * perPacket) * spreadChunkSize
      out.set(data.subarray(from, from + spreadChunkSize), i * spreadChunkSize)
    }
    return out
  }

  /** Adds a payload to the object it belongs to; a complete object goes to the queue. */
  private feed(b: Uint8Array, payload: Payload, pos: bigint) {
    const { st, offset, size } = payload
    if (offset === 0) {
      // an object left incomplete by lost packets is dropped here
      st.buf = new Uint8Array(payload.objectSize)
      st.number = payload.number
      st.filled = 0
      st.time = payload.time
      st.key = payload.key
      st.pos = pos
    }
    else if (!st.buf || st.buf.length !== payload.objectSize || st.number !== payload.number || offset > st.filled) {
      // continues something that was not read (seek, damage)
      st.buf = null
      return
    }
    else if (offset < st.filled) {
      return
    }
    st.buf.set(b.subarray(payload.start, payload.start + size), offset)
    st.filled += size
    if (st.filled < st.buf.length) {
      return
    }
    const data = this.despread(st, st.buf)
    st.buf = null
    if (!isNaN(st.waitKeyTime)) {
      if (!st.key || st.time < st.waitKeyTime) {
        return
      }
      st.waitKeyTime = NaN
    }
    if (st.key && st === this.main) {
      this.remember(this.packetOf(st.pos), st.time)
    }
    this.queue.push({ track: st.track, data, time: st.time, key: st.key, pos: st.pos })
  }

  /**
   * The next data packet starts somewhere in `b`, not at its beginning (bytes missing or added in the file): look for
   * its error correction header. Returns the offset, or -1.
   */
  private resync(b: Uint8Array) {
    for (let i = 1; i + 12 < b.length; i++) {
      if (b[i] === 0x82 && !b[i + 1] && !b[i + 2]) {
        const payloads = this.parsePacket(b, i, b.length - i)
        if (payloads?.length) {
          return i
        }
      }
    }
    return -1
  }

  /** Next media object, or null at the end of the data. Throws what the reader throws (abort, network...). */
  public async readPacket(): Promise<AsfPacket | null> {
    while (!this.queue.length) {
      let length = this.packetSize
      if (this.dataEnd > 0n) {
        const left = Number(this.dataEnd - this.pos)
        if (left < 12) {
          return null
        }
        length = Math.min(length, left)
      }
      if (this.reader.getPos() !== this.pos) {
        await this.reader.seek(this.pos)
      }
      const b = await this.reader.readBuffer(length)
      const ecc = b[0] === 0x82 && !b[1] && !b[2]
      const payloads = this.hasEcc && !ecc ? null : this.parsePacket(b, 0, length)
      if (!payloads) {
        const offset = this.hasEcc ? this.resync(b) : -1
        this.pos += BigInt(offset > 0 ? offset : length)
        continue
      }
      this.hasEcc ||= ecc
      for (const payload of payloads) {
        this.feed(b, payload, this.pos)
      }
      this.pos += BigInt(length)
    }
    return this.queue.shift()!
  }

  // ---- seeking

  /** The stream seeks go by: the first video, or the first audio of a file without video. */
  private get main(): TrackState | undefined {
    return this.states.find((s) => s.track.type === 'video') ?? this.states[0]
  }

  private get packetCount() {
    return this.dataEnd > 0n ? Math.ceil(Number(this.dataEnd - this.dataStart) / this.packetSize) : 0
  }

  private packetOf(pos: bigint) {
    return Math.floor(Number(pos - this.dataStart) / this.packetSize)
  }

  private get scanPackets() {
    return Math.max(1, Math.floor(SCAN_BYTES / this.packetSize))
  }

  private remember(packet: number, time: number) {
    const keys = this.keys
    let i = keys.length
    while (i > 0 && keys[i - 1].packet > packet) {
      i--
    }
    for (let k = i - 1; k >= 0 && keys[k].packet === packet; k--) {
      if (keys[k].time === time) {
        return
      }
    }
    keys.splice(i, 0, { packet, time })
  }

  /** The media objects that start in data packets [from, to). */
  private async scan(from: number, to: number): Promise<ObjectStart[]> {
    from = Math.max(from, 0)
    to = Math.min(to, this.packetCount)
    if (from >= to) {
      return []
    }
    const pos = this.dataStart + BigInt(from) * BigInt(this.packetSize)
    const length = Math.min((to - from) * this.packetSize, Number(this.dataEnd - pos))
    await this.reader.seek(pos)
    const b = await this.reader.readBuffer(length)
    const starts: ObjectStart[] = []
    for (let i = from, o = 0; i < to; i++, o += this.packetSize) {
      const payloads = this.parsePacket(b, o, Math.min(this.packetSize, length - o))
      for (const payload of payloads ?? []) {
        // an object that does not fit in what is left of a cut file will never be complete
        if (payload.offset === 0 && Number(this.dataEnd - pos) - o >= payload.objectSize) {
          const { st, time, key } = payload
          starts.push({ st, time, key, packet: i })
          if (key && st === this.main) {
            this.remember(i, time)
          }
        }
      }
    }
    return starts
  }

  /** From the first and last objects of the file (captures and cut files). */
  private async measureDuration() {
    const step = this.scanPackets
    const count = this.packetCount
    const first = await this.scan(0, step)
    if (!first.length) {
      return 0
    }
    const start = Math.max(0, first.reduce((t, s) => Math.min(t, s.time), Infinity))
    for (let to = count, i = 0; to > 0 && i < 8; to -= step, i++) {
      const starts = await this.scan(to - step, to)
      if (starts.length) {
        return Math.max(0, starts.reduce((t, s) => Math.max(t, s.time), 0) - start)
      }
    }
    return 0
  }

  /** The Simple Index Objects come after the data, one per video stream in stream order. */
  private async readIndex() {
    this.indexRead = true
    const r = this.reader
    if (this.options.useIndex === false || this.fileSize <= 0n || this.main?.track.type !== 'video') {
      return
    }
    let at = this.dataEnd
    while (at + 56n <= this.fileSize) {
      await r.seek(at)
      const b = await r.readBuffer(56)
      const size = rl64(b, 16)
      if (size < 24) {
        return
      }
      if (guid(b, 0) === Guid.SIMPLE_INDEX) {
        const interval = rl64(b, 40) / 10000
        const count = Math.min(rl32(b, 52), Math.floor((size - 56) / 6), Math.floor(Number(this.fileSize - at - 56n) / 6))
        if (interval > 0 && count > 1) {
          const entries = await r.readBuffer(count * 6)
          const packets = new Uint32Array(count)
          for (let i = 0; i < count; i++) {
            packets[i] = rl32(entries, i * 6)
          }
          this.index = { interval, packets }
        }
        return
      }
      at += BigInt(size)
    }
  }

  /** Walks from data packet `from` until the main stream passes ts: the last keyframe with time <= ts, if any. */
  private async walk(from: number, ts: number, limit: number): Promise<Key | null> {
    const main = this.main
    const step = this.scanPackets
    let found: Key | null = null
    for (let at = from; at < limit; at += step) {
      for (const start of await this.scan(at, Math.min(at + step, limit))) {
        if (start.st !== main) {
          continue
        }
        if (start.time > ts) {
          return found
        }
        if (start.key) {
          found = { packet: start.packet, time: start.time }
        }
      }
    }
    return found
  }

  private async locateByIndex(ts: number): Promise<Key | null> {
    if (!this.index) {
      return null
    }
    const { interval, packets } = this.index
    // entry i: data packet of the last keyframe at or before i * interval, on the clock that includes the preroll
    const i = Math.min(Math.floor((ts + this.preroll) / interval), packets.length - 1)
    const packet = packets[i]
    if (packet >= this.packetCount) {
      return null
    }
    return this.walk(packet, ts, this.packetCount)
  }

  /** Without an index: find where the main stream reaches ts, then go back to the keyframe before it. */
  private async locateBySearch(ts: number): Promise<Key | null> {
    const main = this.main
    const step = this.scanPackets
    let lo: Key = { packet: 0, time: 0 }
    let hi: Key = { packet: this.packetCount, time: Math.max(this.duration, ts + 1) }
    for (const key of this.keys) {
      if (key.time <= ts && key.packet >= lo.packet) {
        lo = key
      }
      else if (key.time > ts && key.packet + 1 < hi.packet) {
        // the packet itself stays in: it may also hold earlier objects
        hi = { packet: key.packet + 1, time: key.time }
      }
    }
    for (let i = 0; i < 32 && hi.packet - lo.packet > step; i++) {
      // times are not proportional to bytes in VBR files: halve now and then so a bad guess cannot repeat
      const ratio = i % 3 === 2 ? 0.5 : (ts - lo.time) / Math.max(hi.time - lo.time, 1)
      const room = hi.packet - lo.packet
      const guess = lo.packet + Math.min(Math.max(Math.floor(room * ratio) - (step >> 1), 1), room - 1)
      let first: ObjectStart | undefined
      let past: ObjectStart | undefined
      for (let at = guess; at < hi.packet && !first; at += step) {
        const starts = (await this.scan(at, Math.min(at + step, hi.packet))).filter((s) => s.st === main)
        first = starts[0]
        past = starts.find((s) => s.time > ts)
      }
      if (!first || first.time > ts) {
        hi = { packet: guess, time: first?.time ?? hi.time }
      }
      else {
        lo = { packet: first.packet, time: first.time }
        if (past) {
          hi = { packet: Math.min(past.packet + 1, hi.packet), time: past.time }
          break
        }
      }
    }
    let found = await this.walk(lo.packet, ts, hi.packet)
    // keyframes may be many seconds apart: go back until one shows up
    for (let to = lo.packet; !found && to > 0; to -= step) {
      for (const start of await this.scan(to - step, to)) {
        if (start.st === main && start.key && start.time <= ts) {
          found = { packet: start.packet, time: start.time }
        }
      }
    }
    return found
  }

  /**
   * Data packet to start reading from so that every audio stream has its object of time ts: audio may be written before
   * the video of the same time.
   */
  private async audioStart(packet: number, ts: number) {
    const step = this.scanPackets
    const missing = new Set(this.states.filter((s) => s.track.type === 'audio' && s !== this.main))
    if (!missing.size) {
      return packet
    }
    const seen = new Set<TrackState>()
    for (let at = packet, i = 0; i < 2 && at < this.packetCount && seen.size < missing.size; at += step, i++) {
      for (const start of await this.scan(at, at + step)) {
        if (start.st.track.type === 'audio' && !seen.has(start.st)) {
          seen.add(start.st)
          if (start.time <= ts) {
            missing.delete(start.st)
          }
        }
      }
    }
    for (const st of [...missing]) {
      if (!seen.has(st)) {
        // no audio around here at all
        missing.delete(st)
      }
    }
    let from = packet
    const limit = packet - Math.ceil(MAX_AUDIO_LEAD / this.packetSize)
    for (let to = packet; missing.size && to > 0 && to > limit; to -= step) {
      const starts = await this.scan(to - step, to)
      for (let i = starts.length - 1; i >= 0; i--) {
        if (missing.has(starts[i].st) && starts[i].time <= ts) {
          missing.delete(starts[i].st)
          from = Math.min(from, starts[i].packet)
        }
      }
    }
    return from
  }

  private restart(pos: bigint, waitKeyTime: number, mainKeyTime: number) {
    this.queue.length = 0
    this.pos = pos
    for (const st of this.states) {
      st.buf = null
      st.filled = 0
      st.waitKeyTime = st.track.type === 'video' ? (st === this.main ? mainKeyTime : waitKeyTime) : NaN
    }
  }

  /** Byte seek (AVSeekFlags.BYTE): continue from the data packet that holds pos. */
  public async seekByte(pos: bigint) {
    const packet = pos > this.dataStart ? this.packetOf(pos) : 0
    this.restart(this.dataStart + BigInt(packet) * BigInt(this.packetSize), -Infinity, -Infinity)
    await this.reader.seek(this.pos)
  }

  /**
   * Seek to the video keyframe at or before ts (ms), or to the audio object at or before it in a file without video.
   * Returns its time (ms), or NaN if the file cannot be searched.
   */
  public async seekTo(ts: number): Promise<number> {
    const main = this.main
    if (!main) {
      return NaN
    }
    let key: Key | null = null
    if (ts > 0) {
      if (!this.packetCount) {
        return NaN
      }
      if (!this.indexRead) {
        try {
          await this.readIndex()
        }
        catch (error) {
          // no usable index
        }
      }
      key = await this.locateByIndex(ts) ?? await this.locateBySearch(ts)
    }
    if (!key) {
      // the beginning (also when nothing before ts is a keyframe)
      this.restart(this.dataStart, NaN, NaN)
      await this.reader.seek(this.pos)
      return 0
    }
    const packet = await this.audioStart(key.packet, ts)
    this.restart(this.dataStart + BigInt(packet) * BigInt(this.packetSize), -Infinity, key.time)
    await this.reader.seek(this.pos)
    return key.time
  }
}

interface HeaderExtras {
  metadata: Record<string, string>
  languages: string[]
  aspects: Map<number, { num: number, den: number }>
  streams: Map<number, { bitrate: number, language: number, frameTime: number }>
}
