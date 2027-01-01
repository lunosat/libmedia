#!/bin/bash
# Assembles the StellaPlay package from the CI artifacts.
# Usage: build/stellaplay/package.sh <artifacts-dir> <out-dir>
#   <artifacts-dir>/js/{js,worklet}, wasm-*/<name>.wasm, wasm-audio-tools/{resample,stretchpitch}/*.wasm
# Out: libmedia-<version>.tar.gz (player, worklets, wasm, licenses, NOTICE, SHA256SUMS),
#      libmedia-<version>.sha256 (same list, for the consumer to pin), the corresponding source tarballs and RELEASE.md.
set -euo pipefail
ART=$(cd "$1" && pwd)
mkdir -p "$2"
OUT=$(cd "$2" && pwd)
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
FFMPEG=$(cd "$ROOT/../FFmpeg" && pwd)

if [[ "${GITHUB_REF_TYPE:-}" == "tag" ]]; then
  VERSION="${GITHUB_REF_NAME#v}"
else
  VERSION="1.4.0-sp.dev+$(git -C "$ROOT" rev-parse --short HEAD)"
fi
NAME="libmedia-$VERSION"
PKG="$OUT/$NAME"
rm -rf "$PKG" && mkdir -p "$PKG/wasm"

cp "$ART"/js/js/* "$PKG/"
cp "$ART/js/worklet/AudioSourceWorkletProcessor.js" "$PKG/audio-worklet.js"
cp "$ART/js/worklet/AudioSourceWorkletProcessor2.js" "$PKG/audio-worklet-threads.js"
for d in "$ART"/wasm-*/; do
  find "$d" -name '*.wasm' -exec cp {} "$PKG/wasm/" \;
done

# every module must be valid WebAssembly (baseline and SIMD both validate in Node 22)
node -e '
const fs = require("fs"), dir = process.argv[1];
let bad = 0;
for (const f of fs.readdirSync(dir)) {
  const ok = WebAssembly.validate(fs.readFileSync(dir + "/" + f));
  if (!ok) bad++;
  console.log((ok ? "ok  " : "BAD ") + f + " " + fs.statSync(dir + "/" + f).size);
}
process.exit(bad ? 1 : 0);
' "$PKG/wasm"

FFMPEG_SHA=$(git -C "$FFMPEG" rev-parse HEAD)
LIBMEDIA_SHA=$(git -C "$ROOT" rev-parse HEAD)
cp "$ROOT/COPYING.LGPLv3" "$PKG/COPYING.LGPLv3"
cp "$FFMPEG/COPYING.GPLv3" "$PKG/COPYING.GPLv3"
cp "$ROOT/CHANGES-stellaplay.md" "$PKG/"
cat > "$PKG/NOTICE.txt" <<NOTICE
libmedia $VERSION for StellaPlay
Fork of libmedia by Gaoxing Zhao (https://github.com/zhaohappy/libmedia), modified by lunosat.
Changes: CHANGES-stellaplay.md. Source of this exact build:
  https://github.com/lunosat/libmedia/tree/$LIBMEDIA_SHA
  and the source tarballs attached to the release (libmedia-$VERSION-source.tar.gz, ffmpeg-$FFMPEG_SHA-source.tar.gz).

JavaScript (avplayer.js, *.avplayer.js, audio-worklet*.js): LGPL-3.0-or-later, see COPYING.LGPLv3.
  Includes cheap and common (MIT, https://github.com/zhaohappy/cheap, https://github.com/zhaohappy/common).
  Includes fflate (MIT, Copyright (c) 2026 Arjun Barrett, https://github.com/101arrowz/fflate).
WebAssembly (wasm/*.wasm): built from FFmpeg (https://github.com/zhaohappy/FFmpeg commit $FFMPEG_SHA,
  branch libmedia7.0) configured with --enable-gpl --enable-version3, and SoundTouch (stretchpitch.wasm, LGPL-2.1):
  GPL-3.0-or-later as a whole, see COPYING.GPLv3. Build scripts: build/ in the libmedia source.
NOTICE

(cd "$PKG" && find . -type f ! -name SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort | xargs sha256sum > SHA256SUMS)
cp "$PKG/SHA256SUMS" "$OUT/$NAME.sha256"
tar -C "$OUT" -czf "$OUT/$NAME.tar.gz" "$NAME"

# corresponding source: this repository with its submodules, and the FFmpeg tree used
SRC="$OUT/src/$NAME-source"
mkdir -p "$SRC"
# lib/, dist/ and product/ hold upstream's prebuilt binaries (not source, and not used: everything here is built from source)
git -C "$ROOT" archive HEAD -- . ':(exclude)lib' ':(exclude)dist' ':(exclude)product' | tar -x -C "$SRC"
git -C "$ROOT" submodule foreach --quiet 'git archive HEAD | tar -x -C "'"$SRC"'/$sm_path"'
tar -C "$OUT/src" -czf "$OUT/$NAME-source.tar.gz" "$NAME-source"
git -C "$FFMPEG" archive --prefix="ffmpeg-$FFMPEG_SHA/" HEAD | gzip -9 > "$OUT/ffmpeg-$FFMPEG_SHA-source.tar.gz"
rm -rf "$OUT/src" "$PKG"

cat > "$OUT/RELEASE.md" <<REL
libmedia $VERSION (fork for StellaPlay). Built by GitHub Actions from $LIBMEDIA_SHA.

- \`$NAME.tar.gz\`: avplayer.js (UMD) and chunks, audio-worklet.js, wasm/ (baseline decoders, h264/hevc SIMD,
  resample, stretchpitch), licenses and NOTICE.
- \`$NAME.sha256\`: sha256 of every file in the package.
- \`$NAME-source.tar.gz\` and \`ffmpeg-$FFMPEG_SHA-source.tar.gz\`: the corresponding source.

$(sed -n '/^## /,$p' "$ROOT/CHANGES-stellaplay.md")
REL

echo "version=$VERSION" >> "${GITHUB_OUTPUT:-/dev/null}"
ls -la "$OUT"
