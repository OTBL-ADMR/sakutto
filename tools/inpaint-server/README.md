# Text-removal helper (optional)

In-place image translation can erase the source text before drawing the translation. In the
browser that runs on single-thread WASM (or WebGPU), which takes many seconds per manga page
with LaMa. This helper runs the models on your GPU instead, through onnxruntime:

| System               | Backend                                                |
| -------------------- | ------------------------------------------------------ |
| Windows              | DirectML: any DX12 GPU (Radeon, Intel Arc/Xe, GeForce) |
| macOS                | Core ML (Apple silicon)                                |
| Linux, NVIDIA        | CUDA (`--cuda`)                                        |
| Linux, AMD Radeon    | MIGraphX/ROCm (`--rocm`, needs ROCm installed)         |
| Linux, anything else | all CPU cores                                          |

It listens on `127.0.0.1:8765` only, answers only browser-extension origins (web pages get
403, and a Host check blocks DNS rebinding), and keeps nothing on disk.

## Setup

Windows (PowerShell):

```powershell
powershell -ExecutionPolicy Bypass -File setup_inpaint_server.ps1
.venv\Scripts\python server.py --model lama
```

Linux / macOS:

```sh
bash setup_inpaint_server.sh          # or --cuda / --rocm, see the top of the script
.venv/bin/python server.py --model lama
```

Afterwards start it with `start_inpaint_server.bat` (Windows) or `./start_inpaint_server.sh`
(Linux/macOS). On Linux, `./start_inpaint_server.sh --install-service` runs it at login as a
systemd user service.

Then in Sakutto settings: **In-place translation → Text removal → Local server (GPU)**, and
allow access when asked.

Options: `--model migan` (faster, weaker on textured or translucent bubbles), `--port`,
`--provider dml|coreml|cuda|migraphx|rocm|cpu` to force a backend.

Each request prints the backend, image size, number of model windows and time.

## Models

| File                     | Source                                                                                                                                                | License    |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `lama_fp32.onnx`         | [Carve/LaMa-ONNX](https://huggingface.co/Carve/LaMa-ONNX) @ `c3c0c9e4`                                                                                | Apache-2.0 |
| `lama_int4_int8_r4.onnx` | [othytenk/lama-int4-int8](https://huggingface.co/othytenk/lama-int4-int8) @ `b52ebb64` (rank-4 export, used where a GPU backend rejects the fp32 one) | Apache-2.0 |
| `migan_pipeline_v2.onnx` | [andraniksargsyan/migan](https://huggingface.co/andraniksargsyan/migan) @ `406830d0`                                                                  | MIT        |

The setup scripts check each file's sha256 before using it.

## Tests

`python -m unittest test_server` runs the planning, compositing and HTTP checks with a fake
model (needs only numpy and Pillow).
