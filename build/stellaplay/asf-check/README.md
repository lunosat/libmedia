# ASF (WMV / WMA) demuxer checks

Runs `packages/avformat/src/formats/asf/AsfDemuxer.ts` in Node (it has no cheap/libmedia dependencies) against FFmpeg.

```sh
# every packet (bytes and times) against ffmpeg's framemd5
ffmpeg -v error -copyts -i file.wmv -map '0:v?' -map '0:a?' -c copy -copyinkf -f framemd5 ff.md5
npx tsx build/stellaplay/asf-check/compare.mts file.wmv ff.md5
# seeking with the Simple Index and without it, against the keyframes of a full read; VERBOSE=1 prints every seek and
# its cost, BUF=1048576 is the IOReader buffer of the player
BUF=1048576 VERBOSE=1 npx tsx build/stellaplay/asf-check/seek.mts file.wmv
```

Differences that are expected: FFmpeg splits MP3 and MPEG-4 into frames with its parsers (IAsfFormat does it for MP3),
and in damaged files it returns objects with a lost piece filled with zeros, which AsfDemuxer drops.
