@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Unity Launcher - Catalog Server
echo Запускаю локальный сервер каталога...
echo.
node tools\serve-catalog.js
echo.
echo Сервер остановлен.
pause
