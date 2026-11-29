#!/usr/bin/env bash
# Sets up the Sakutto text-removal helper on macOS (Core ML on Apple silicon) or Linux:
# a Python venv with onnxruntime and the LaMa / MI-GAN models, sha256-checked.
#
#   bash setup_inpaint_server.sh
set -euo pipefail
cd "$(dirname "$0")"

python3 -c 'import sys; assert sys.version_info >= (3, 10), "Python 3.10+ required"'
[ -x .venv/bin/python ] || python3 -m venv .venv
.venv/bin/python -m pip install --upgrade pip >/dev/null
# The macOS onnxruntime wheel includes the Core ML backend. For NVIDIA on Linux, install
# onnxruntime-gpu instead.
.venv/bin/python -m pip install --upgrade onnxruntime numpy pillow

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
fetch migan_pipeline_v2.onnx \
  https://huggingface.co/andraniksargsyan/migan/resolve/406830d0fa60666da0071c342ad2fbc8f30c5c64/migan_pipeline_v2.onnx \
  6f1f3530a1a2324b19752018ce756088b07973cda8d7d890034ace5c8a48c40b

.venv/bin/python -c "import onnxruntime as o; print('onnxruntime', o.__version__, o.get_available_providers())"
echo
echo "Start the server:"
echo "  $(pwd)/.venv/bin/python $(pwd)/server.py --model lama"
