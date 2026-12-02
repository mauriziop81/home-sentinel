@echo off
cd /d "%~dp0"
echo Avvio Home Sentinel su http://localhost:3443 ...
start "" "http://localhost:3443/#controller"
node server/index.js
pause
