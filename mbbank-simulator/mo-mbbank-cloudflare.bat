@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Dang khoi dong MBBank Simulator + Cloudflare Tunnel...
npm run tunnel
pause
