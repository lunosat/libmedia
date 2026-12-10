import { RmDemuxer } from '../../../packages/avformat/src/formats/rm/RmDemuxer.ts'
import { FileReader } from './node-reader.mts'
const file = process.argv[2]

// truth: all video keyframes (first pass)
const truth: number[] = []
{
  const dm = new RmDemuxer(new FileReader(file))
  await dm.readHeader()
  let p
  while ((p = await dm.readPacket().catch(() => null))) if (p.track.type === 'video' && p.key) truth.push(p.pts)
}
const expected = (t: number) => { let b = NaN; for (const k of truth) if (k <= t) b = k; return b }

const targets = [1000, 5000, 60000, 600000, 1234567, 3000000, 4500000, 6000000, 6050000, 30000, 2999000]
let fails = 0
for (const warm of [false, true]) {
  const reader = new FileReader(file)
  const dm = new RmDemuxer(reader, { useIndex: process.env.NOINDEX ? false : true })
  await dm.readHeader()
  for (const t of targets) {
    const s0 = reader.seeks, b0 = reader.bytesRead, t0 = performance.now()
    const got = await dm.seekTo(t)
    const cost = { seeks: reader.seeks - s0, kb: Math.round((reader.bytesRead - b0) / 1024), ms: Math.round(performance.now() - t0) }
    // first packets after seek
    let firstVideo: any = null, firstAudio: any = null
    for (let i = 0; i < 400 && (!firstVideo || !firstAudio); i++) {
      const p = await dm.readPacket()
      if (!p) break
      if (p.track.type === 'video' && !firstVideo) firstVideo = p
      if (p.track.type === 'audio' && !firstAudio) firstAudio = p
    }
    const aMs = firstAudio ? firstAudio.pts * 1000 / firstAudio.track.timeBase.den : NaN
    // the reader may start a little earlier (an earlier keyframe) to catch the start of the audio super block
    const ok = got === expected(t) && firstVideo?.key && firstVideo.pts <= got && aMs <= got + 50
    if (!ok) fails++
    console.log(`${warm ? 'warm' : 'cold'} target ${t} -> key ${got} (expected ${expected(t)}) firstVideo ${firstVideo?.pts}${firstVideo?.key ? 'K' : ''} firstAudio ${aMs.toFixed(0)}ms`, cost, ok ? 'OK' : 'FAIL')
  }
}
console.log('fails', fails, 'keyframes', truth.length)
