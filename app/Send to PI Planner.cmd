@echo off
py "%~dp0send_to_pi_planner.py" %*
if errorlevel 1 pause
