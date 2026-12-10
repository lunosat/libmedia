# RealMedia demuxer checks

Runs `packages/avformat/src/formats/rm/RmDemuxer.ts` in Node (it has no cheap/libmedia dependencies) against FFmpeg.

```sh
# every packet (bytes and timestamps) against ffmpeg's framemd5
ffmpeg -v error -i file.rmvb -map 0 -c copy -f framemd5 ff.md5
npx tsx build/stellaplay/rm-check/compare.mts file.rmvb ff.md5
# seeking: keyframe found vs. the real one, cost in reads; NOINDEX=1 ignores the INDX chunk, BUF=1048576 is the
# IOReader buffer of the player
BUF=1048576 NOINDEX=1 npx tsx build/stellaplay/rm-check/seek.mts file.rmvb
```

Audio timestamps differ from ffmpeg's by up to a few ms inside a Cook super block: ffmpeg rounds each frame to whole
milliseconds (23 ms for 1024 samples at 44.1 kHz), the demuxer counts samples.
