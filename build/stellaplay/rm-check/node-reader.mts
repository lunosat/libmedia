import { openSync, readSync, fstatSync } from 'node:fs'
import type { RmReader } from '../../../packages/avformat/src/formats/rm/RmDemuxer.ts'

/** Buffered file reader with the IOReader calls RmDemuxer uses (big endian). Counts seeks and bytes for the tests. */
export class FileReader implements RmReader {
  fd: number
  size: bigint
  buf = Buffer.alloc(0)
  bufPos = 0n
  pos = 0n
  seeks = 0
  bytesRead = 0
  constructor(path: string) {
    this.fd = openSync(path, 'r')
    this.size = BigInt(fstatSync(this.fd).size)
  }
  private ensure(n: number) {
    const off = Number(this.pos - this.bufPos)
    if (this.pos >= this.bufPos && off + n <= this.buf.length) return off
    const len = Math.max(n, Number(process.env.BUF ?? 65536))
    const b = Buffer.alloc(len)
    const got = readSync(this.fd, b, 0, len, Number(this.pos))
    this.bytesRead += got
    if (got < n) throw new Error('END')
    this.buf = b.subarray(0, got)
    this.bufPos = this.pos
    return 0
  }
  async readUint8() { const o = this.ensure(1); this.pos += 1n; return this.buf[o] }
  async readUint16() { const o = this.ensure(2); this.pos += 2n; return this.buf.readUInt16BE(o) }
  async readUint32() { const o = this.ensure(4); this.pos += 4n; return this.buf.readUInt32BE(o) }
  async readString(n: number) { const o = this.ensure(n); this.pos += BigInt(n); return String.fromCharCode(...this.buf.subarray(o, o + n)) }
  async readBuffer(n: number) { if (n === 0) return new Uint8Array(0); const o = this.ensure(n); this.pos += BigInt(n); return new Uint8Array(this.buf.subarray(o, o + n)) }
  async skip(n: number) { this.pos += BigInt(n) }
  async seek(p: bigint) { if (p < this.bufPos || p > this.bufPos + BigInt(this.buf.length)) this.seeks++; this.pos = p }
  getPos() { return this.pos }
  async fileSize() { return this.size }
}
