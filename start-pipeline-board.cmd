@echo off
rem Opens the pipeline board (http://localhost:8090); starts the hidden server first if it is not already running.
curl.exe -s -o nul --max-time 2 http://127.0.0.1:8090/ || (
  wscript.exe "%~dp0run-hidden.vbs"
  timeout /t 2 /nobreak >nul
)
rem ponytail: a second server.js finds the port taken, opens the app window (openBrowser) and exits.
node "%~dp0server.js" --open
