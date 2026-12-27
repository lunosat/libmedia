import { openSync, readSync, fstatSync } from 'node:fs'
import type { AsfReader } from '../../../packages/avformat/src/formats/asf/AsfDemuxer.ts'

/** Buffered file reader with the IOReader calls AsfDemuxer uses. Counts seeks and bytes for the tests. */
export class FileReader implements AsfReader {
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
  async readBuffer(n: number) {
    if (n === 0) return new Uint8Array(0)
    let off = Number(this.pos - this.bufPos)
    if (off < 0 || off + n > this.buf.length) {
      const b = Buffer.alloc(Math.max(n, Number(process.env.BUF ?? 65536)))
      const got = readSync(this.fd, b, 0, b.length, Number(this.pos))
      this.bytesRead += got
      this.buf = b.subarray(0, got)
      this.bufPos = this.pos
      off = 0
      if (got < n) throw new Error('END')
    }
    this.pos += BigInt(n)
    return new Uint8Array(this.buf.subarray(off, off + n))
  }
  async seek(p: bigint) {
    if (p < this.bufPos || p > this.bufPos + BigInt(this.buf.length)) this.seeks++
    this.pos = p
  }
  getPos() { return this.pos }
  async fileSize() { return this.size }
}
