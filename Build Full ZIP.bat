@echo off
setlocal
title PI Planner - Build Full ZIP
py -3 -B "%~dp0packaging\build_full.py"
if errorlevel 1 (
  echo No ZIP was published. Check the message above.
  pause
  exit /b 1
)
echo.
echo Extract the ZIP into a new folder before running Start PI Planner.bat.
pause
