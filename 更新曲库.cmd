@echo off
chcp 65001 >nul
setlocal
title 天音 - 更新曲库
cd /d "%~dp0"
if exist "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe" (
  "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe" scripts\import-catalog.py >nul
  goto done
)
where py.exe >nul 2>nul
if not errorlevel 1 (
  py.exe -3 scripts\import-catalog.py >nul
  goto done
)
python.exe --version >nul 2>nul
if not errorlevel 1 (
  python.exe scripts\import-catalog.py >nul
  goto done
)
echo Python 3 is required to update the Excel catalog.
echo The music player itself does not require Python.
pause
exit /b 1
:done
if errorlevel 1 (
  echo Catalog update failed. The source Excel file was not changed.
) else (
  echo Catalog updated. Refresh the music player to load it.
)
pause
