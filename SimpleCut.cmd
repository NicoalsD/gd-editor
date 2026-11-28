@echo off
rem Starts SimpleCut and opens it in the browser (http://127.0.0.1:8765).
rem The console window can stay minimized; it closes ~2 min after the last tab.
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (py -3 -m simplecut.app %*) else (python -m simplecut.app %*)
