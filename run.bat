@echo off
rem Starts SQL Dump Viewbench and opens it in your browser.
rem The first run creates .venv and installs requirements.txt.
rem
rem   run.bat              start on http://127.0.0.1:8000
rem   run.bat --reload     extra arguments go to uvicorn
rem   set PORT=9000        pick another port before running
rem   SQL_DIR, MAX_UPLOAD_MB and CACHE_SIZE are read by the app as usual.

setlocal
title SQL Dump Viewbench
cd /d "%~dp0"

if not defined PORT set "PORT=8000"
set "URL=http://127.0.0.1:%PORT%"
set "PY=.venv\Scripts\python.exe"

rem Already running? Just open it.
curl.exe -s --max-time 2 "%URL%/" 2>nul | findstr /i /c:"Viewbench" >nul
if not errorlevel 1 (
    echo Already running at %URL%
    start "" "%URL%"
    exit /b 0
)

if not exist "%PY%" (
    echo Creating virtual environment...
    where py >nul 2>nul
    if errorlevel 1 (python -m venv .venv) else (py -3 -m venv .venv)
)
"%PY%" --version >nul 2>nul
if errorlevel 1 (
    echo.
    echo Could not set up .venv. Install Python 3 from https://www.python.org/downloads/,
    echo delete the .venv folder if there is one, and run this again.
    pause
    exit /b 1
)

rem Install only when requirements.txt differs from what was last installed.
fc /b requirements.txt .venv\requirements.installed >nul 2>nul
if errorlevel 1 (
    echo Installing dependencies...
    "%PY%" -m pip install --disable-pip-version-check -q -r requirements.txt
    if errorlevel 1 goto install_failed
    copy /y requirements.txt .venv\requirements.installed >nul
)

rem Open the browser once the server answers, giving up after about 30 seconds.
start "" /b powershell -NoProfile -Command "$end = (Get-Date).AddSeconds(30); while ((Get-Date) -lt $end) { Start-Sleep -Milliseconds 500; curl.exe -fs -o NUL --max-time 2 '%URL%/healthz'; if ($LASTEXITCODE -eq 0) { Start-Process '%URL%'; break } }"

echo Starting at %URL%  (Ctrl+C to stop)
"%PY%" -m uvicorn app:app --host 127.0.0.1 --port %PORT% %*
if errorlevel 1 (
    echo.
    echo The server stopped with an error. If port %PORT% is in use, run: set "PORT=9000" ^& run.bat
    pause
    exit /b 1
)
exit /b 0

:install_failed
echo.
echo Dependency install failed. See the messages above.
pause
exit /b 1
