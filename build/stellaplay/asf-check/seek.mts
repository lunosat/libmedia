import { AsfDemuxer, type AsfPacket } from '../../../packages/avformat/src/formats/asf/AsfDemuxer.ts'
import { FileReader } from './node-reader.mts'
const file = process.argv[2]

// truth: every packet of a first pass
const all: AsfPacket[] = []
let main = 0
{
  const dm = new AsfDemuxer(new FileReader(file))
  await dm.readHeader()
  let p
  while ((p = await dm.readPacket())) all.push(p)
  main = (dm.tracks.find((t) => t.type === 'video') ?? dm.tracks[0]).id
}
const keys = all.filter((p) => p.track.id === main && p.key).map((p) => p.time)
const last = Math.max(...all.map((p) => p.time))
const targets = [0.5, 0.02, 0.9, 0.33, 0.97, 0.1, 0.7].map((f) => Math.round(last * f))
targets.push(last + 5000, keys[keys.length >> 1], 0)
let fails = 0
for (const useIndex of process.env.NOINDEX ? [false] : [true, false]) {
  const reader = new FileReader(file)
  const dm = new AsfDemuxer(reader, { useIndex })
  await dm.readHeader()
  for (const t of targets) {
    const seeks = reader.seeks, bytes = reader.bytesRead
    const got = await dm.seekTo(t)
    const cost = `${reader.seeks - seeks} seeks ${Math.round((reader.bytesRead - bytes) / 1024)} KB`
    let want = NaN
    for (const k of keys) if (k <= t) want = k
    if (isNaN(want) || t === 0) want = 0
    // the first packet of every stream after the seek, and that the rest follows without holes
    const first = new Map<number, AsfPacket>()
    const after: AsfPacket[] = []
    for (let i = 0; i < 600; i++) {
      const p = await dm.readPacket()
      if (!p) break
      after.push(p)
      if (!first.has(p.track.id)) first.set(p.track.id, p)
    }
    const video = first.get(main)
    let ok = got === want && !!video && (t <= 0 || video.time === want || want === 0)
    const notes: string[] = []
    for (const [id, p] of first) {
      const list = all.filter((x) => x.track.id === id)
      const mine = after.filter((x) => x.track.id === id)
      const at = list.findIndex((x) => x.pos === p.pos && x.time === p.time && x.data.length === p.data.length)
      if (at < 0 || mine.some((x, k) => list[at + k]?.time !== x.time || list[at + k]?.data.length !== x.data.length)) {
        ok = false
        notes.push(`stream ${id} has holes`)
      }
      if (p.track.type === 'audio' && t <= last) {
        notes.push(`audio ${id} from ${p.time}`)
        if (p.time > t && at > 0) {
          ok = false
          notes.push('LATE')
        }
      }
    }
    if (!ok) fails++
    if (!ok || process.env.VERBOSE) console.log(`${useIndex ? 'index' : 'search'} ${t} -> ${got} (expected ${want}), video from ${video?.time}, ${notes.join(', ')}; ${cost} ${ok ? 'OK' : 'FAIL'}`)
  }
}
console.log(`${fails ? 'FAIL' : 'OK'}: ${fails} fails, ${keys.length} keyframes, ${last} ms`)
