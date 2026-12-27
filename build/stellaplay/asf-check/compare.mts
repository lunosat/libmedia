import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { AsfDemuxer } from '../../../packages/avformat/src/formats/asf/AsfDemuxer.ts'
import { FileReader } from './node-reader.mts'

const [file, refPath] = process.argv.slice(2)
const md5 = (d: Uint8Array) => createHash('md5').update(d).digest('hex')

// ffmpeg was told -map 0:v -map 0:a: video streams first, then audio
const ref: Record<number, { dts: number, size: number, md5: string }[]> = {}
const den: Record<number, number> = {}
for (const line of readFileSync(refPath, 'utf8').split('\n')) {
  const tb = line.match(/^#tb (\d+): (\d+)\/(\d+)/)
  if (tb) den[+tb[1]] = +tb[3] / +tb[2]
  if (!line || line.startsWith('#')) continue
  const [s, dts, , , size, sum] = line.split(',').map((x) => x.trim())
  ;(ref[+s] ??= []).push({ dts: +dts * 1000 / den[+s], size: +size, md5: sum })
}

const dm = new AsfDemuxer(new FileReader(file))
const header = await dm.readHeader()
console.log('duration', header.duration)
const mine = new Map(dm.tracks.map((t) => [t, [] as { time: number, size: number, md5: string, key: boolean }[]]))
const t0 = performance.now()
let p
while ((p = await dm.readPacket())) {
  mine.get(p.track)!.push({ time: p.time, size: p.data.length, md5: md5(p.data), key: p.key })
}
console.log('read in', Math.round(performance.now() - t0), 'ms')
const order = [...header.tracks.filter((t) => t.type === 'video'), ...header.tracks.filter((t) => t.type === 'audio')]
let bad = 0
order.forEach((track, i) => {
  const list = mine.get(track)!
  const r = ref[i] ?? []
  let data = 0, time = 0, first = -1, back = 0
  for (let k = 0; k < Math.max(list.length, r.length); k++) {
    if (list[k]?.md5 !== r[k]?.md5) {
      data++
      if (first < 0) first = k
    }
    else if (Math.abs(list[k].time - r[k].dts) > 1) time++
    if (k && list[k]?.time < list[k - 1]?.time) back++
  }
  bad += data + time
  const tag = track.type === 'video' ? String.fromCharCode(...[0, 8, 16, 24].map((s) => (track.codecTag >> s) & 255)) : track.codecTag.toString(16)
  console.log(`${track.type} ${track.id} ${tag}: mine ${list.length} ffmpeg ${r.length}, different ${data} (first ${first}), time off ${time}, times going back ${back}, keys ${list.filter((x) => x.key).length}`)
  if (first >= 0) console.log('  first:', list[first], r[first])
})
console.log(bad ? 'DIFFERENT' : 'EQUAL')
