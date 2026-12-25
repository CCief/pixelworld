@echo off
chcp 65001 >nul
cd /d "%~dp0"
title PixelWorld - frp tunnel (127.0.0.1:32768 -^> https://frp-end.com:20075)
set PORT=32768
set HOST=127.0.0.1
set TRUST_PROXY=1
echo.
echo   Public URL : https://frp-end.com:20075/
echo   Local bind : http://127.0.0.1:32768/  (SakuraFrp tunnel forwards 20075 here)
echo   Close this window to stop the backend. Keep SakuraFrp running.
echo.
node --no-warnings server/index.js
pause
