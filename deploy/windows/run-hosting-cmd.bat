@echo off
setlocal
where py.exe >nul 2>nul
if not errorlevel 1 goto use_py
where python.exe >nul 2>nul
if not errorlevel 1 goto use_python
echo Python was not found on THIS PC. PI Planner needs Python 3.11 or newer.
exit /b 1
:use_py
echo Running Python hosting setup/control through CMD; PowerShell is not used.
py -3 -B "%~dp0local_hosting.py" %*
set "hosting_exit=%errorlevel%"
if not "%hosting_exit%"=="0" echo Python hosting command failed or Windows denied Python. Copy all error lines above.
exit /b %hosting_exit%
:use_python
echo Running Python hosting setup/control through CMD; PowerShell is not used.
python -B "%~dp0local_hosting.py" %*
set "hosting_exit=%errorlevel%"
if not "%hosting_exit%"=="0" echo Python hosting command failed or Windows denied Python. Copy all error lines above.
exit /b %hosting_exit%
