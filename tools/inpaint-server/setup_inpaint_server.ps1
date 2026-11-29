# Sets up the Sakutto text-removal helper on Windows: a Python venv with onnxruntime-directml
# (any DX12 GPU: Radeon, Intel Arc/Xe, GeForce) and the LaMa / MI-GAN models, sha256-checked.
#
#   powershell -ExecutionPolicy Bypass -File setup_inpaint_server.ps1
#
# Then start it with the command printed at the end.

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

$models = @(
  @{
    Name   = 'lama_fp32.onnx'
    Url    = 'https://huggingface.co/Carve/LaMa-ONNX/resolve/c3c0c9e468934d62e79c329e35d82dd09ff8c444/lama_fp32.onnx'
    Size   = 208044816
    Sha256 = '1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6'
  },
  @{
    # Rank-4 int4/int8 LaMa (as in the extension): DirectML rejects the fp32 export.
    Name   = 'lama_int4_int8_r4.onnx'
    Url    = 'https://huggingface.co/othytenk/lama-int4-int8/resolve/b52ebb642126086fe3da1524a3b1d7629ae4c6a9/lama_int4_int8_r4.onnx'
    Size   = 36931151
    Sha256 = '4e3b78a253eb4abf21896811c928ffa91214b916e5d6ced24cecdd7999b4aaa1'
  },
  @{
    Name   = 'migan_pipeline_v2.onnx'
    Url    = 'https://huggingface.co/andraniksargsyan/migan/resolve/406830d0fa60666da0071c342ad2fbc8f30c5c64/migan_pipeline_v2.onnx'
    Size   = 28079181
    Sha256 = '6f1f3530a1a2324b19752018ce756088b07973cda8d7d890034ace5c8a48c40b'
  }
)

function Invoke-Candidate([string[]]$Command, [string[]]$Arguments) {
  $rest = @()
  if ($Command.Length -gt 1) { $rest = $Command[1..($Command.Length - 1)] }
  & $Command[0] @rest @Arguments
}

$python = $null
foreach ($candidate in @(@('py', '-3.12'), @('py', '-3.11'), @('py', '-3'), @('python'))) {
  try {
    $ok = Invoke-Candidate $candidate @('-c', 'import sys; print(sys.version_info[:2] >= (3, 10))') 2>$null
    if ($ok -eq 'True') { $python = $candidate; break }
  } catch { }
}
if (-not $python) { throw 'Python 3.10 or newer is required (https://www.python.org/downloads/).' }

if (-not (Test-Path '.venv\Scripts\python.exe')) {
  Write-Host 'Creating .venv ...'
  Invoke-Candidate $python @('-m', 'venv', '.venv')
}
$venvPython = Join-Path $here '.venv\Scripts\python.exe'
# pip writes notices to stderr; Windows PowerShell would turn them into terminating
# errors under 'Stop', so native calls run under 'Continue' and are checked by exit code.
$ErrorActionPreference = 'Continue'
& $venvPython -m pip install --quiet --upgrade pip
# onnxruntime-directml replaces onnxruntime; never install both.
$plain = & $venvPython -c "import importlib.metadata as m; print(any((d.metadata['Name'] or '').lower() == 'onnxruntime' for d in m.distributions()))"
if ($plain -eq 'True') { & $venvPython -m pip uninstall -y onnxruntime | Out-Null }
& $venvPython -m pip install --upgrade onnxruntime-directml numpy pillow
if ($LASTEXITCODE -ne 0) { throw 'pip install failed.' }
$ErrorActionPreference = 'Stop'

New-Item -ItemType Directory -Force -Path 'models' | Out-Null
foreach ($model in $models) {
  $path = Join-Path $here ('models\' + $model.Name)
  $ok = $false
  if (Test-Path $path) {
    $ok = (Get-FileHash -Algorithm SHA256 $path).Hash.ToLower() -eq $model.Sha256
  }
  if (-not $ok) {
    Write-Host ('Downloading ' + $model.Name + ' (' + [math]::Round($model.Size / 1MB) + ' MB) ...')
    $partial = $path + '.part'
    Invoke-WebRequest -Uri $model.Url -OutFile $partial -UseBasicParsing
    $hash = (Get-FileHash -Algorithm SHA256 $partial).Hash.ToLower()
    if ($hash -ne $model.Sha256) {
      Remove-Item $partial
      throw ($model.Name + ' failed the sha256 check: ' + $hash)
    }
    Move-Item -Force $partial $path
  }
  Write-Host ('OK  ' + $model.Name)
}

& $venvPython -c "import onnxruntime as o; print('onnxruntime', o.__version__, o.get_available_providers())"
Write-Host ''
Write-Host 'Start the server (keep the window open):'
Write-Host ('  "' + $venvPython + '" "' + (Join-Path $here 'server.py') + '" --model lama')
Write-Host 'Then in Sakutto settings choose Text removal > Local server (GPU) and allow access.'
