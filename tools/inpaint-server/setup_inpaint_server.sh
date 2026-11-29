#!/usr/bin/env bash
# Sets up the Sakutto text-removal helper on Linux or macOS: a Python venv with onnxruntime
# and the LaMa / MI-GAN models, sha256-checked.
#
#   bash setup_inpaint_server.sh            # CPU on Linux, Core ML on Apple silicon
#   bash setup_inpaint_server.sh --cuda     # NVIDIA on Linux (onnxruntime-gpu)
#   bash setup_inpaint_server.sh --rocm     # AMD Radeon on Linux (MIGraphX/ROCm), see below
#
# AMD: install ROCm and MIGraphX first, then give the pip arguments for AMD's onnxruntime
# build of your ROCm version (they change with each release; see
# https://rocm.docs.amd.com -> "Install ONNX Runtime for Radeon GPUs"), for example:
#   ORT_ROCM_PIP="onnxruntime-rocm -f https://repo.radeon.com/rocm/manylinux/rocm-rel-6.4/" \
#     bash setup_inpaint_server.sh --rocm
# Without a GPU backend the server still uses every CPU core, which is several times faster
# than the browser's single-thread WASM.
set -euo pipefail
cd "$(dirname "$0")"

backend=default
case "${1:-}" in
  --cuda) backend=cuda ;;
  --rocm) backend=rocm ;;
  "") ;;
  *) echo "usage: $0 [--cuda|--rocm]" >&2; exit 2 ;;
esac
if [ "$backend" = rocm ] && [ -z "${ORT_ROCM_PIP:-}" ]; then
  echo "Set ORT_ROCM_PIP to AMD's pip arguments for your ROCm version (see the top of this file)." >&2
  exit 2
fi

python3 -c 'import sys; assert sys.version_info >= (3, 10), "Python 3.10+ required"'
[ -x .venv/bin/python ] || python3 -m venv .venv
.venv/bin/python -m pip install --upgrade pip >/dev/null
# Only one onnxruntime package may be installed at a time.
.venv/bin/python -m pip uninstall -y onnxruntime onnxruntime-gpu onnxruntime-rocm >/dev/null 2>&1 || true
.venv/bin/python -m pip install --upgrade numpy pillow
case "$backend" in
  # The macOS wheel includes the Core ML backend.
  default) .venv/bin/python -m pip install --upgrade onnxruntime ;;
  cuda) .venv/bin/python -m pip install --upgrade onnxruntime-gpu ;;
  # shellcheck disable=SC2086 # AMD's arguments are meant to split.
  rocm) .venv/bin/python -m pip install $ORT_ROCM_PIP ;;
esac

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

fetch() {
  local name=$1 url=$2 sum=$3 path="models/$1"
  if [ -f "$path" ] && [ "$(sha256 "$path")" = "$sum" ]; then echo "OK  $name"; return; fi
  echo "Downloading $name ..."
  curl -fL --retry 3 -o "$path.part" "$url"
  if [ "$(sha256 "$path.part")" != "$sum" ]; then rm -f "$path.part"; echo "$name failed the sha256 check" >&2; exit 1; fi
  mv "$path.part" "$path"
  echo "OK  $name"
}

mkdir -p models
fetch lama_fp32.onnx \
  https://huggingface.co/Carve/LaMa-ONNX/resolve/c3c0c9e468934d62e79c329e35d82dd09ff8c444/lama_fp32.onnx \
  1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6
fetch lama_int4_int8_r4.onnx \
  https://huggingface.co/othytenk/lama-int4-int8/resolve/b52ebb642126086fe3da1524a3b1d7629ae4c6a9/lama_int4_int8_r4.onnx \
  4e3b78a253eb4abf21896811c928ffa91214b916e5d6ced24cecdd7999b4aaa1
fetch migan_pipeline_v2.onnx \
  https://huggingface.co/andraniksargsyan/migan/resolve/406830d0fa60666da0071c342ad2fbc8f30c5c64/migan_pipeline_v2.onnx \
  6f1f3530a1a2324b19752018ce756088b07973cda8d7d890034ace5c8a48c40b

.venv/bin/python -c "import onnxruntime as o; print('onnxruntime', o.__version__, o.get_available_providers())"
echo
echo "Start the server:"
echo "  $(pwd)/.venv/bin/python $(pwd)/server.py --model lama"
echo "Optional: run it at login with the systemd user unit in sakutto-inpaint.service."
