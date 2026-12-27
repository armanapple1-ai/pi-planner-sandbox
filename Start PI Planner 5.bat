@echo off
setlocal
title PI Planner 5.1
if not exist "%~dp0launcher.py" goto ready
if not defined PI_PLANNER_HOME set "PI_PLANNER_HOME=%LOCALAPPDATA%\PIPlanner"
set "PI_PLANNER_DB=%PI_PLANNER_HOME%\planner.sqlite3"
if /i "%~1"=="shared-stop" goto ready
py -3 -B "%~dp0launcher.py" --prepare
if not errorlevel 1 goto ready
pause
exit /b 1
:ready
rem Console-compatible starter. Double-click Open PI Planner 5.1.vbs for a console-free launch. Default local launches
rem run in sandbox-only mode (--edition sandbox) using sample data and default owner alex.morgan (app\org-config.json).
rem
rem   Start PI Planner 5.bat            opens the PI Planner 5 menu window (desktop\pi-planner-menu.pyw)
rem   Start PI Planner 5.bat menu       shows the same menu as text in this console
rem   Start PI Planner 5.bat ACTION [arguments]   runs one choice directly. ACTION is local,
rem                                     desktop, shared-start, shared-setup, shared-stop,
rem                                     daily-remote, weekend-remote or oncall (these three run
rem                                     on the bundled runtime automation\runtime\python).
rem The menu window runs the same commands as the sections below itself, without a console
rem window, and shows their messages (keep command() in desktop\pi-planner-menu.pyw in step).
rem Without pyw.exe the text menu is shown here; without tkinter the window opens it instead.

rem This folder and this file, fixed before SHIFT or CD can change what %0 means.
set "here=%~dp0"
set "starter=%~f0"
set "action=%~1"
set "args="
set "menu_note="
if "%action%"=="" goto window
if /i "%action%"=="menu" goto take_args
if /i "%action%"=="local" goto take_args
if /i "%action%"=="desktop" goto take_args
if /i "%action%"=="shared-start" goto take_args
if /i "%action%"=="shared-setup" goto take_args
if /i "%action%"=="shared-stop" goto take_args
if /i "%action%"=="daily-remote" goto take_args
if /i "%action%"=="weekend-remote" goto take_args
if /i "%action%"=="oncall" goto take_args
rem Any other arguments: the text menu, passing them on to the chosen action as before.
set "action=menu"
set "args=%*"
goto dispatch

:take_args
shift /1
:take_args_next
if "%~1"=="" goto dispatch
set "args=%args% %1"
shift /1
goto take_args_next

:dispatch
if /i "%action%"=="local" goto local
if /i "%action%"=="desktop" goto desktop
if /i "%action%"=="shared-start" goto shared_start
if /i "%action%"=="shared-setup" goto shared_setup
if /i "%action%"=="shared-stop" goto shared_stop
if /i "%action%"=="daily-remote" goto daily_remote
if /i "%action%"=="weekend-remote" goto weekend_remote
if /i "%action%"=="oncall" goto oncall
goto menu

:window
set "menu_note=  (The menu window needs Python's pyw.exe; showing the text menu instead.)"
where pyw.exe >nul 2>nul || goto menu
start "" pyw -3 -B "%here%desktop\pi-planner-menu.pyw" "%starter%"
if errorlevel 1 goto menu
exit /b 0

:menu
cls
echo.
echo   PI PLANNER 5.1
echo   ==============
if defined menu_note echo %menu_note%
echo.
echo   1  PI Planner 5.1          - run on this PC and open it in your browser
echo   2  PI Planner 5 Desktop    - run on this PC in its own window
echo   3  Shared website: start   - host PI Planner 5.1 for colleagues (HTTPS)
echo   4  Shared website: set up  - first-time setup on the hosting PC
echo   5  Shared website: stop
echo   6  Daily remote list       - combine, show the email, ask, send, clear the team files
echo   7  Weekend remote list     - combine, show the email, ask, send, clear the team files
echo   8  On-call / on-site list  - combine, choose banks, ask, email managers and teams
echo   Q  Quit
echo.
echo   Use one choice at a time.
echo.
choice /c 12345678Q /n /m "  Choose 1-8 or Q: "
if errorlevel 9 exit /b 0
if errorlevel 8 goto oncall
if errorlevel 7 goto weekend_remote
if errorlevel 6 goto daily_remote
if errorlevel 5 goto shared_stop
if errorlevel 4 goto shared_setup
if errorlevel 3 goto shared_start
if errorlevel 2 goto desktop
if errorlevel 1 goto local
goto menu

:local
rem Reuses a running PI Planner 5 Desktop server, else runs app\server.py --edition sandbox.
cd /d "%here%"
if not defined PI_PLANNER_DB set "PI_PLANNER_DB=%here%app\planner.sqlite3"
py -B "desktop\open-local.py" --edition sandbox %args%
pause
exit /b

:desktop
cd /d "%here%"
py -B "desktop\pi-planner-desktop.py" %args%
if errorlevel 1 pause
exit /b

:shared_start
echo Starting shared PI Planner on this PC...
call "%here%deploy\windows\run-hosting-cmd.bat" start %args%
goto shared_done

:shared_setup
echo First-time HTTPS setup for the PC that will HOST PI Planner.
echo Colleagues who only view the website should open its URL instead.
call "%here%deploy\windows\run-hosting-cmd.bat" setup %args%
goto shared_done

:shared_stop
call "%here%deploy\windows\run-hosting-cmd.bat" stop %args%
goto shared_done

:daily_remote
set "script=Daily Remote List.py"
goto automation_script

:weekend_remote
set "script=Weekend Remote List.py"
goto automation_script

:oncall
set "script=oncall_onsite_with_archive.py"
goto automation_script

:automation_script
rem The scripts run on the bundled runtime (pandas, openpyxl and pywin32), not on this PC's Python.
rem Each one shows what it will email and asks before it sends anything or clears a team file.
rem The Automation scripts screen of the menu window (key 6) adds schedules and a review window.
set "runtime=%here%automation\runtime\python\python.exe"
if exist "%runtime%" goto automation_run
echo.
echo   The automation runtime is missing from this PI Planner folder:
echo     %runtime%
echo   Build it once, on a PC with internet access and Microsoft Excel, from this folder:
echo     py -B packaging\build_automation_runtime.py
echo.
pause
exit /b 1

:automation_run
cd /d "%here%"
"%runtime%" -B "%here%automation\%script%" %args%
pause
exit /b

:shared_done
set "hosting_result=%errorlevel%"
if not "%hosting_result%"=="0" echo It failed. Copy the complete error above so it can be diagnosed.
pause
exit /b %hosting_result%
