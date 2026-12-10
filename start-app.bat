@echo off
setlocal
set "ROOT=%~dp0"
if exist "D:\" (
  if not defined OLLAMA_MODELS set "OLLAMA_MODELS=D:\ollama_models"
  if not defined HF_CACHE_DIR set "HF_CACHE_DIR=D:\hf_cache"
)

rem --- 1. Start Ollama (if installed and not already running) ---
netstat -ano | findstr /r /c:":11434 .*LISTENING" >nul
if not errorlevel 1 (
  echo Ollama already running on port 11434.
  goto :start_backend
)

set "OLLAMA_BIN="
where ollama >nul 2>nul && set "OLLAMA_BIN=ollama"
if not defined OLLAMA_BIN if exist "%LOCALAPPDATA%\Programs\Ollama\ollama.exe" set "OLLAMA_BIN=%LOCALAPPDATA%\Programs\Ollama\ollama.exe"
if not defined OLLAMA_BIN (
  echo Ollama not found - running in offline MiniLM mode only.
  goto :start_backend
)
echo Starting Ollama on 127.0.0.1:11434 (models: %OLLAMA_MODELS%) ...
start "Ollama Offline AI" /min "%OLLAMA_BIN%" serve
ping -n 3 127.0.0.1 >nul

:start_backend
netstat -ano | findstr /r /c:":4000 .*LISTENING" >nul
if not errorlevel 1 (
  echo Backend already running on port 4000.
  goto :start_frontend
)
echo Starting Backend on http://localhost:4000 ...
start "Code Analyzer Backend" /min /d "%ROOT%backend" cmd /c "npm start"

:start_frontend
netstat -ano | findstr /r /c:":5173 .*LISTENING" >nul
if not errorlevel 1 (
  echo Frontend already running on port 5173.
  goto :done
)
echo Starting Frontend on http://localhost:5173 ...
start "Code Analyzer Frontend" /min /d "%ROOT%frontend" cmd /c "npm run dev"

:done
ping -n 5 127.0.0.1 >nul
echo.
echo App ready at http://localhost:5173/
echo Double-click stop-app.bat anytime to stop all services.
if /i not "%~1"=="--no-browser" start "" "http://localhost:5173/"
