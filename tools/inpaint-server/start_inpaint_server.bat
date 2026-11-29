@echo off
rem Starts the Sakutto text-removal helper. Double-click, or put a shortcut to this file in
rem shell:startup to start it at login. Pass --model migan to use MI-GAN instead of LaMa.
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo Run setup_inpaint_server.ps1 first.
  pause
  exit /b 1
)
".venv\Scripts\python.exe" server.py --model lama %*
pause
