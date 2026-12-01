@echo off
chcp 65001 >nul
setlocal
title 天音 - 音乐播放器
cd /d "%~dp0"
where node.exe >nul 2>nul
if not errorlevel 1 (
  node.exe server.mjs --open
  goto done
)
if exist "%ProgramFiles%\nodejs\node.exe" (
  "%ProgramFiles%\nodejs\node.exe" server.mjs --open
  goto done
)
if exist "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe" (
  "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe" server.mjs --open
  goto done
)
echo Node.js 22 or later is required.
echo Please install Node.js from https://nodejs.org and try again.
pause
exit /b 1
:done
if errorlevel 1 pause
