#!/usr/bin/env bash
# Set up a YouTube audio mirror host (today spark-d, later a home NAS). Idempotent.
#
# Run from a DSH host (pico, cookie, chip, byte), not from a Spark (Spark-to-Spark ssh
# is locked to a status probe):
#   ops/setup-mirror-host.sh <ssh-target> [root]
#   ops/setup-mirror-host.sh derrick@dgx-spark-d             # root defaults to aerobeat-audio
#
# The host must be on home broadband: YouTube's bot check blocks the UCF campus
# address and datacenter ranges. CPU and network only, no GPU.
#
# Installs under ~/<root>/tools: Node 22, a yt-dlp venv (yt-dlp[default] — current
# releases need a JS runtime, which is Node here), and this repo. Writes
# ~/<root>/seed.sh. Mirror data lives in ~/<root>/audio and ~/<root>/state.
set -euo pipefail

TARGET="${1:?usage: setup-mirror-host.sh <ssh-target> [root]}"
ROOT="${2:-aerobeat-audio}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
CACHE="${AEROBEAT_MIRROR_CACHE:-$HOME/.cache/aerobeat-mirror}"
NODE_VERSION="${NODE_VERSION:-22.22.0}"
mkdir -p "$CACHE"
# A private pip on this host for downloads (system python may have none).
[ -x "$CACHE/pipvenv/bin/python" ] || python3 -m venv "$CACHE/pipvenv"
PIP="$CACHE/pipvenv/bin/python -m pip"
remote() { ssh -o BatchMode=yes "$TARGET" "$@"; }

ARCH="$(remote uname -m | tail -1)"
case "$ARCH" in
  aarch64) NODE_ARCH=arm64; PLAT=(--platform manylinux_2_28_aarch64 --platform manylinux_2_17_aarch64 --platform manylinux2014_aarch64 --platform any) ;;
  x86_64)  NODE_ARCH=x64;   PLAT=(--platform manylinux_2_28_x86_64 --platform manylinux_2_17_x86_64 --platform manylinux2014_x86_64 --platform any) ;;
  *) echo "unsupported arch $ARCH" >&2; exit 1 ;;
esac
echo "target $TARGET arch=$ARCH root=~/$ROOT"

WHEELS="$CACHE/wheels-$ARCH"
rm -rf "$WHEELS" && mkdir -p "$WHEELS"
$PIP download -q --only-binary=:all: "${PLAT[@]}" --python-version 3.12 --implementation cp "yt-dlp[default]" -d "$WHEELS"
[ -f "$CACHE/node-$NODE_ARCH.tar.xz" ] || curl -sSL "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$NODE_ARCH.tar.xz" -o "$CACHE/node-$NODE_ARCH.tar.xz"

remote "mkdir -p ~/$ROOT/tools/dl ~/$ROOT/audio ~/$ROOT/state"
rsync -a --delete "$WHEELS/" "$TARGET:$ROOT/tools/wheels/"
rsync -a "$CACHE/node-$NODE_ARCH.tar.xz" "$TARGET:$ROOT/tools/dl/"
rsync -a --delete --exclude .git --exclude node_modules "$HERE/" "$TARGET:$ROOT/aerobeat-vendor-youtube/"

remote bash -s "$ROOT" << 'REMOTE'
set -euo pipefail
R=~/"$1"; T="$R/tools"
[ -x "$T/node/bin/node" ] || { mkdir -p "$T/node" && tar xJf "$T"/dl/node-*.tar.xz -C "$T/node" --strip-components=1; }
[ -x "$T/ytvenv/bin/python" ] || python3 -m venv "$T/ytvenv"
"$T/ytvenv/bin/pip" install -q --no-index --upgrade "$T"/wheels/*.whl
cat > "$R/seed.sh" << EOF
#!/usr/bin/env bash
# Seed the mirror from a list of YouTube ids or URLs (one per line, # comments).
#   setsid nohup bash $R/seed.sh $R/ids.txt > $R/seed.log 2>&1 &
export PATH="$T/node/bin:\$PATH"
cd "$R/aerobeat-vendor-youtube"
node scripts/mirror.js add --file "\$1" --root "$R" --per-hour "\${PER_HOUR:-120}" --yt-dlp "$T/ytvenv/bin/yt-dlp" --js-runtime node
EOF
chmod +x "$R/seed.sh"
echo "verify:"
"$T/node/bin/node" --version | sed 's/^/  node /'
"$T/ytvenv/bin/yt-dlp" --version | sed 's/^/  yt-dlp /'
(cd "$R/aerobeat-vendor-youtube" && PATH="$T/node/bin:$PATH" node scripts/mirror.js list --root "$R" | wc -l | sed 's/^/  mirrored songs: /')
REMOTE
echo "done. Seed with: ssh $TARGET 'setsid nohup bash ~/$ROOT/seed.sh \$HOME/$ROOT/ids.txt > ~/$ROOT/seed.log 2>&1 &'"
