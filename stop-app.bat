@echo off
echo Stopping GitHub Code Analyzer (5173, 4000) and Ollama (11434)...
for %%P in (5173 4000 11434) do (
  for /f "tokens=5" %%A in ('netstat -ano ^| findstr /r /c:":%%P .*LISTENING"') do (
    if not "%%A"=="0" taskkill /PID %%A /T /F >nul 2>nul
  )
)
echo All services stopped.
