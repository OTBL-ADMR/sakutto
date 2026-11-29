#!/usr/bin/env python3
"""Sakutto text-removal helper: runs LaMa or MI-GAN on this computer's GPU.

The extension's built-in text removal runs onnxruntime-web on single-thread WASM (or WebGPU
where the browser offers it), which takes many seconds per manga page. This helper runs the
same kind of model through onnxruntime with DirectML (Windows, any DX12 GPU), Core ML
(Apple silicon), CUDA (NVIDIA) or MIGraphX/ROCm (AMD on Linux), and falls back to all CPU
cores.

It listens on loopback only and answers only Sakutto's background page:

    POST /v1/inpaint   {"image": "data:image/png;base64,...", "boxes": [[x, y, w, h], ...]}
                       -> {"image": "data:image/png;base64,...", "provider": "...", ...}
    GET  /health       -> {"model": "lama", "provider": "DmlExecutionProvider"}

Run `setup_inpaint_server.ps1` (Windows) or `setup_inpaint_server.sh` (Linux/macOS) once,
then start it with the command those scripts print.
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import re
import sys
import threading
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable, Sequence

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
# Files to try per model, in order, each with its onnxruntime session config entries.
# LaMa's fp32 export uses tensors above rank 4 in its Fourier units, which DirectML rejects
# at run time; the rank-4 int4/int8 export (the one the extension runs in the browser) is
# the GPU fallback before the CPU.
MODEL_FILES: dict[str, list[tuple[str, dict[str, str]]]] = {
    "lama": [
        ("lama_fp32.onnx", {}),
        ("lama_int4_int8_r4.onnx", {"session.disable_quant_qdq": "1"}),
    ],
    "migan": [("migan_pipeline_v2.onnx", {})],
}
PROVIDER_ORDER = [
    "DmlExecutionProvider",
    "CoreMLExecutionProvider",
    "CUDAExecutionProvider",
    "MIGraphXExecutionProvider",
    "ROCMExecutionProvider",
    "CPUExecutionProvider",
]
PROVIDER_ALIASES = {
    "dml": "DmlExecutionProvider",
    "directml": "DmlExecutionProvider",
    "coreml": "CoreMLExecutionProvider",
    "cuda": "CUDAExecutionProvider",
    "migraphx": "MIGraphXExecutionProvider",
    "rocm": "ROCMExecutionProvider",
    "cpu": "CPUExecutionProvider",
}
EXTENSION_ORIGIN = re.compile(r"^(chrome|moz|safari-web)-extension://[A-Za-z0-9._-]+$")
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "[::1]"}
MAX_BODY_BYTES = 96 * 1024 * 1024
MAX_BOXES = 1024
MAX_PIXELS = 4096 * 4096
LAMA_SIZE = 512


# ---------------------------------------------------------------------------------------
# Planning: the same block grouping and windows as src/engine/inpaint/plan.ts.


@dataclass(frozen=True)
class Box:
    x: int
    y: int
    w: int
    h: int

    @property
    def right(self) -> int:
        return self.x + self.w

    @property
    def bottom(self) -> int:
        return self.y + self.h


def clip_box(raw: Sequence[float], width: int, height: int) -> Box | None:
    x0 = max(0, int(np.floor(raw[0])))
    y0 = max(0, int(np.floor(raw[1])))
    x1 = min(width, int(np.ceil(raw[0] + raw[2])))
    y1 = min(height, int(np.ceil(raw[1] + raw[3])))
    if x1 - x0 < 1 or y1 - y0 < 1:
        return None
    return Box(x0, y0, x1 - x0, y1 - y0)


def block_boxes(boxes: Sequence[Box]) -> list[Box]:
    """Joins lines of one paragraph or bubble, so windows follow the block."""
    blocks = [(b, min(b.w, b.h)) for b in boxes]
    merged = True
    while merged:
        merged = False
        for i in range(len(blocks)):
            for j in range(i + 1, len(blocks)):
                (a, ta), (b, tb) = blocks[i], blocks[j]
                dx = max(0, max(a.x, b.x) - min(a.right, b.right))
                dy = max(0, max(a.y, b.y) - min(a.bottom, b.bottom))
                if max(dx, dy) > min(ta, tb) * 0.75:
                    continue
                left, top = min(a.x, b.x), min(a.y, b.y)
                union = Box(left, top, max(a.right, b.right) - left, max(a.bottom, b.bottom) - top)
                blocks[i] = (union, min(ta, tb))
                del blocks[j]
                merged = True
                break
            if merged:
                break
    return [b for b, _ in blocks]


def block_tiles(box: Box, width: int, height: int, min_tile: int, max_tile: int) -> list[Box]:
    """Square windows along one block, each with surrounding context for the model."""
    horizontal = box.w >= box.h
    short = box.h if horizontal else box.w
    long = box.w if horizontal else box.h
    side = round(min(max_tile, max(min_tile, short * 3.5)))
    context = max(4, round(min((side - min(short, side)) / 2, side * 0.25)))
    along = max(8, side - context * 2)
    long_start = box.x if horizontal else box.y
    cross_center = box.y + box.h / 2 if horizontal else box.x + box.w / 2
    count = max(1, -(-long // along))
    first = long_start + long / 2 - count * along / 2 - context

    def clamp(start: float, size: int, limit: int) -> tuple[int, int]:
        size = min(size, limit)
        return max(0, min(limit - size, round(start))), size

    tiles = []
    for index in range(count):
        a_start, a_size = clamp(first + index * along, side, width if horizontal else height)
        b_start, b_size = clamp(cross_center - side / 2, side, height if horizontal else width)
        if horizontal:
            tiles.append(Box(a_start, b_start, a_size, b_size))
        else:
            tiles.append(Box(b_start, a_start, b_size, a_size))
    return tiles


def contains(outer: Box, inner: Box) -> bool:
    return (
        inner.x >= outer.x
        and inner.y >= outer.y
        and inner.right <= outer.right
        and inner.bottom <= outer.bottom
    )


def plan(boxes: Sequence[Box], width: int, height: int) -> tuple[np.ndarray, list[Box]]:
    mask = np.zeros((height, width), dtype=bool)
    for b in boxes:
        mask[b.y : b.bottom, b.x : b.right] = True
    tiles: list[Box] = []
    for block in block_boxes(boxes):
        for tile in block_tiles(block, width, height, 96, 1024):
            if any(contains(kept, tile) for kept in tiles):
                continue
            tiles = [kept for kept in tiles if not contains(tile, kept)]
            tiles.append(tile)
    return mask, tiles


# ---------------------------------------------------------------------------------------
# Models.

Forward = Callable[[np.ndarray, np.ndarray], np.ndarray]


def lama_window(forward: Forward, rgb: np.ndarray, hole: np.ndarray) -> np.ndarray:
    """LaMa takes a fixed 512x512 float image in 0..1 and a mask with 1 = hole."""
    h, w = hole.shape
    image = Image.fromarray(rgb).resize((LAMA_SIZE, LAMA_SIZE), Image.Resampling.BICUBIC)
    mask = Image.fromarray(hole.astype(np.uint8) * 255).resize(
        (LAMA_SIZE, LAMA_SIZE), Image.Resampling.BILINEAR
    )
    x = np.asarray(image, dtype=np.float32).transpose(2, 0, 1)[None] / 255.0
    m = (np.asarray(mask, dtype=np.float32)[None, None] > 0).astype(np.float32)
    out = np.asarray(forward(x, m), dtype=np.float32)[0].transpose(1, 2, 0)
    if out.max() <= 1.5:  # Some exports return 0..1.
        out = out * 255.0
    out = np.clip(out, 0, 255).astype(np.uint8)
    return np.asarray(Image.fromarray(out).resize((w, h), Image.Resampling.BICUBIC))


def migan_window(forward: Forward, rgb: np.ndarray, hole: np.ndarray) -> np.ndarray:
    """The MI-GAN v2 pipeline takes uint8 image and mask (255 = keep) at any size."""
    x = np.ascontiguousarray(rgb.transpose(2, 0, 1)[None], dtype=np.uint8)
    m = np.where(hole, 0, 255).astype(np.uint8)[None, None]
    out = np.asarray(forward(x, m))[0].transpose(1, 2, 0)
    return np.clip(out, 0, 255).astype(np.uint8)


WINDOW = {"lama": lama_window, "migan": migan_window}


def inpaint(
    model: str, forward: Forward, rgb: np.ndarray, boxes: Sequence[Box]
) -> tuple[np.ndarray, int]:
    height, width = rgb.shape[:2]
    mask, tiles = plan(boxes, width, height)
    out = rgb.copy()
    for tile in tiles:
        ys = slice(tile.y, tile.bottom)
        xs = slice(tile.x, tile.right)
        hole = mask[ys, xs]
        if not hole.any():
            continue
        filled = WINDOW[model](forward, out[ys, xs], hole)
        out[ys, xs][hole] = filled[hole]
    return out, len(tiles)


def describe(error: BaseException) -> str:
    # On a non-English Windows, onnxruntime's DirectML errors can arrive as undecodable bytes
    # (the UnicodeDecodeError then hides the real failure); keep whatever is printable.
    try:
        return f"{type(error).__name__}: {error}"
    except Exception:  # noqa: BLE001
        return type(error).__name__


def open_session(files: list[tuple[Path, dict[str, str]]], wanted: str | None, model: str):
    """First backend and file that load the model and also run it: a GPU backend can
    accept a model and still reject one of its operators at run time (DirectML on the fp32
    LaMa's rank-5 MatMul), so each candidate does a warm-up inpaint before it is used."""
    import onnxruntime as ort

    # The native log would repeat each failure in the console; we report it ourselves.
    ort.set_default_logger_severity(4)
    available = ort.get_available_providers()
    if wanted:
        order = [PROVIDER_ALIASES.get(wanted.lower(), wanted), "CPUExecutionProvider"]
    else:
        order = PROVIDER_ORDER
    failures: list[str] = []
    for provider in [p for p in order if p in available]:
        gpu = provider != "CPUExecutionProvider"
        levels = [ort.GraphOptimizationLevel.ORT_ENABLE_ALL]
        if gpu:
            # Graph fusions sometimes produce node shapes a GPU backend rejects.
            levels.append(ort.GraphOptimizationLevel.ORT_DISABLE_ALL)
        # On the CPU the first (most faithful) file is enough.
        for path, config in files if gpu else files[:1]:
            for level in levels:
                options = ort.SessionOptions()
                options.graph_optimization_level = level
                options.log_severity_level = 4
                for key, value in config.items():
                    options.add_session_config_entry(key, value)
                if provider == "DmlExecutionProvider":
                    # DirectML needs these off.
                    options.enable_mem_pattern = False
                    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
                providers = [provider, "CPUExecutionProvider"] if gpu else [provider]
                optimized = level == ort.GraphOptimizationLevel.ORT_ENABLE_ALL
                label = f"{provider} {path.name} ({'optimized' if optimized else 'unoptimized'})"
                try:
                    session = ort.InferenceSession(str(path), sess_options=options, providers=providers)
                    forward = session_forward(session)
                    started = time.perf_counter()
                    warm = np.full((256, 256, 3), 200, dtype=np.uint8)
                    inpaint(model, forward, warm, [Box(100, 120, 60, 16)])
                    warm_ms = (time.perf_counter() - started) * 1000
                    return session, forward, session.get_providers()[0], label, warm_ms
                except Exception as error:  # noqa: BLE001 - try the next candidate
                    message = describe(error)
                    print(f"[inpaint] {label}: cannot run ({message[:160]})", file=sys.stderr, flush=True)
                    failures.append(f"{label}: {message[:200]}")
    raise RuntimeError("No usable onnxruntime backend:\n  " + "\n  ".join(failures))


def session_forward(session) -> Forward:
    names = [i.name for i in session.get_inputs()]
    image_name = "image" if "image" in names else names[0]
    mask_name = "mask" if "mask" in names else names[1]
    output = session.get_outputs()[0].name

    def forward(image: np.ndarray, mask: np.ndarray) -> np.ndarray:
        return session.run([output], {image_name: image, mask_name: mask})[0]

    return forward


# ---------------------------------------------------------------------------------------
# HTTP.


def decode_data_url(value: str) -> np.ndarray:
    match = re.match(r"^data:image/(png|jpeg|webp);base64,", value)
    if not match:
        raise ValueError("image must be a PNG, JPEG or WebP data URL")
    raw = base64.b64decode(value[match.end() :], validate=True)
    with Image.open(io.BytesIO(raw)) as image:
        if image.width * image.height > MAX_PIXELS:
            raise ValueError("image is too large")
        return np.asarray(image.convert("RGB"))


def encode_png(rgb: np.ndarray) -> str:
    buffer = io.BytesIO()
    Image.fromarray(rgb).save(buffer, format="PNG", compress_level=1)
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")


def parse_boxes(value: object, width: int, height: int) -> list[Box]:
    if not isinstance(value, list) or not 0 < len(value) <= MAX_BOXES:
        raise ValueError(f"boxes must be a list of 1..{MAX_BOXES} [x, y, w, h]")
    boxes = []
    for raw in value:
        if (
            not isinstance(raw, list)
            or len(raw) != 4
            or not all(isinstance(n, (int, float)) and np.isfinite(n) for n in raw)
        ):
            raise ValueError("each box must be [x, y, w, h]")
        box = clip_box(raw, width, height)
        if box:
            boxes.append(box)
    if not boxes:
        raise ValueError("no box lies inside the image")
    return boxes


class Service:
    def __init__(self, model: str, forward: Forward, provider: str) -> None:
        self.model = model
        self.forward = forward
        self.provider = provider
        self.lock = threading.Lock()

    def handle(self, body: dict) -> dict:
        rgb = decode_data_url(str(body.get("image", "")))
        boxes = parse_boxes(body.get("boxes"), rgb.shape[1], rgb.shape[0])
        started = time.perf_counter()
        with self.lock:  # One GPU, one run at a time.
            out, windows = inpaint(self.model, self.forward, rgb, boxes)
        milliseconds = (time.perf_counter() - started) * 1000
        print(
            f"[inpaint] {self.model}/{self.provider} {rgb.shape[1]}x{rgb.shape[0]} "
            f"{len(boxes)} areas, {windows} windows, {milliseconds:.0f} ms",
            flush=True,
        )
        return {
            "image": encode_png(out),
            "provider": self.provider,
            "milliseconds": round(milliseconds),
            "windows": windows,
        }


def make_handler(service: Service, port: int):
    allowed_hosts = {f"{host}:{port}" for host in LOOPBACK_HOSTS}

    class Handler(BaseHTTPRequestHandler):
        server_version = "SakuttoInpaint/1"

        def log_message(self, format: str, *args) -> None:  # noqa: A002
            pass

        def _refuse_foreign(self) -> bool:
            # Host check stops DNS rebinding; Origin check stops web pages. Extension pages
            # send their own origin; a missing Origin is a local tool such as curl.
            if self.headers.get("Host", "") not in allowed_hosts:
                self._json(403, {"error": "host not allowed"})
                return True
            origin = self.headers.get("Origin")
            if origin is not None and not EXTENSION_ORIGIN.match(origin):
                self._json(403, {"error": "origin not allowed"})
                return True
            return False

        def _json(self, status: int, payload: dict) -> None:
            data = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            origin = self.headers.get("Origin")
            if origin and EXTENSION_ORIGIN.match(origin):
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_OPTIONS(self) -> None:  # noqa: N802
            if self._refuse_foreign():
                return
            self.send_response(204)
            origin = self.headers.get("Origin")
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Access-Control-Allow-Methods", "GET, POST")
                self.send_header("Access-Control-Allow-Headers", "Content-Type")
                self.send_header("Vary", "Origin")
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            if self._refuse_foreign():
                return
            if self.path.rstrip("/") in ("/health", "/v1/health"):
                self._json(200, {"model": service.model, "provider": service.provider})
            else:
                self._json(404, {"error": "not found"})

        def do_POST(self) -> None:  # noqa: N802
            if self._refuse_foreign():
                return
            if self.path.rstrip("/") != "/v1/inpaint":
                self._json(404, {"error": "not found"})
                return
            length = int(self.headers.get("Content-Length") or 0)
            if not 0 < length <= MAX_BODY_BYTES:
                self._json(413, {"error": "body too large or empty"})
                return
            try:
                body = json.loads(self.rfile.read(length))
                if not isinstance(body, dict):
                    raise ValueError("body must be a JSON object")
                self._json(200, service.handle(body))
            except ValueError as error:
                self._json(400, {"error": str(error)})
            except Exception as error:  # noqa: BLE001 - report, keep serving
                message = describe(error)
                print(f"[inpaint] failed: {message}", file=sys.stderr, flush=True)
                self._json(500, {"error": message})

    return Handler


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--model", choices=sorted(MODEL_FILES), default="lama")
    parser.add_argument("--port", type=int, help="default 8765, or the next free fallback")
    parser.add_argument("--host", default="127.0.0.1", choices=["127.0.0.1", "::1", "localhost"])
    parser.add_argument("--models-dir", type=Path, default=HERE / "models")
    parser.add_argument(
        "--provider",
        help="force a backend: dml, coreml, cuda, migraphx, rocm or cpu (default: the fastest available)",
    )
    args = parser.parse_args(argv)

    files = [
        (args.models_dir / name, config)
        for name, config in MODEL_FILES[args.model]
        if (args.models_dir / name).is_file()
    ]
    if not files:
        print(f"Missing models in {args.models_dir}. Run the setup script first.", file=sys.stderr)
        return 1
    _session, forward, provider, label, warm_ms = open_session(files, args.provider, args.model)
    service = Service(args.model, forward, provider)
    print(f"[inpaint] {args.model} on {label}, warm-up {warm_ms:.0f} ms", flush=True)

    server_class = ThreadingHTTPServer
    if ":" in args.host:
        import socket

        class V6(ThreadingHTTPServer):
            address_family = socket.AF_INET6

        server_class = V6
    # Windows reserves port ranges for Hyper-V/WSL (`netsh interface ipv4 show
    # excludedportrange protocol=tcp`); binding inside one fails with WinError 10013.
    ports = [args.port] if args.port else [8765, 18765, 28765, 38765]
    httpd = None
    for port in ports:
        try:
            httpd = server_class((args.host, port), make_handler(service, port))
            break
        except OSError as error:
            print(f"[inpaint] port {port} is unavailable ({describe(error)})", file=sys.stderr, flush=True)
    if httpd is None:
        print(
            "[inpaint] No port could be opened. Another copy may already be running, or Windows "
            "reserves these ports: check `netsh interface ipv4 show excludedportrange "
            "protocol=tcp` and start with --port <free port>.",
            file=sys.stderr,
        )
        return 1
    port = httpd.server_address[1]
    host = f"[{args.host}]" if ":" in args.host else args.host
    print(f"[inpaint] listening on http://{host}:{port}", flush=True)
    if port != 8765:
        print(
            f"[inpaint] Not the default port: set http://{host}:{port} as the text-removal "
            "server address in Sakutto settings.",
            flush=True,
        )
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
