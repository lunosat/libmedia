import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { RmDemuxer } from '../../../packages/avformat/src/formats/rm/RmDemuxer.ts'
import { FileReader } from './node-reader.mts'

const [file, refPath, limitArg] = process.argv.slice(2)
const limit = Number(limitArg ?? Infinity)
const md5 = (d: Uint8Array) => createHash('md5').update(d).digest('hex')

const ref: Record<number, { dts: number, pts: number, size: number, md5: string }[]> = {}
for (const line of readFileSync(refPath, 'utf8').split('\n')) {
  if (!line || line.startsWith('#')) continue
  const [s, dts, pts, , size, sum] = line.split(',').map((x) => x.trim())
  ;(ref[+s] ??= []).push({ dts: +dts, pts: +pts, size: +size, md5: sum })
}

const t0 = Date.now()
const reader = new FileReader(file)
const dm = new RmDemuxer(reader)
const header = await dm.readHeader()
console.log('duration', header.duration, 'tracks', header.tracks.map((t) => ({ ...t, extradata: t.extradata && Buffer.from(t.extradata).toString('hex') })))
// ffmpeg stream index = order of MDPR; ours: same order (we drop logical-fileinfo, which comes last here)
const mine: Record<number, { pts: number, dts: number, size: number, md5: string, key: boolean }[]> = {}
let n = 0
while (n < limit) {
  let p
  try {
    p = await dm.readPacket()
  }
  catch (e) {
    console.log('stopped:', (e as Error).message)
    break
  }
  if (!p) break
  ;(mine[p.track.index] ??= []).push({ pts: p.pts, dts: p.dts, size: p.data.length, md5: md5(p.data), key: p.key })
  n++
}
console.log('packets', n, 'in', Date.now() - t0, 'ms')
for (const [i, list] of Object.entries(mine)) {
  const r = ref[+i] ?? []
  const track = header.tracks[+i]
  const toMs = (v: number) => track.timeBase.den === 1000 ? v : v * 1000 / track.timeBase.den
  let dataBad = 0, ptsBad = 0, firstBad = -1, maxPtsErr = 0
  const m = Math.min(list.length, r.length)
  for (let k = 0; k < m; k++) {
    if (list[k].md5 !== r[k].md5 || list[k].size !== r[k].size) { dataBad++; if (firstBad < 0) firstBad = k }
    const err = Math.abs(toMs(list[k].pts) - r[k].pts)
    maxPtsErr = Math.max(maxPtsErr, err)
    if (err > 1.5) ptsBad++
  }
  const keys = list.filter((x) => x.key).length
  console.log(`track ${i} ${track.codec}: mine ${list.length} ref ${r.length} dataMismatch ${dataBad} (first ${firstBad}) ptsOff>1.5ms ${ptsBad} maxPtsErr ${maxPtsErr.toFixed(2)} keys ${keys}`)
  if (firstBad >= 0) console.log('  first bad', list[firstBad], r[firstBad])
  // dts monotonic?
  let back = 0
  for (let k = 1; k < list.length; k++) if (list[k].dts < list[k - 1].dts) back++
  console.log('  dts going back:', back)
}
