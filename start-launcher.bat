@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Unity Launcher

if exist "%LOCALAPPDATA%\UnityLauncher\UnityLauncherBootstrap.exe" (
  start "" "%LOCALAPPDATA%\UnityLauncher\UnityLauncherBootstrap.exe"
  exit /b 0
)
if exist "dist\UnityLauncherBootstrap.exe" (
  start "" "dist\UnityLauncherBootstrap.exe"
  exit /b 0
)
if exist "dist\win-unpacked\Unity Launcher.exe" (
  start "" "dist\win-unpacked\Unity Launcher.exe"
  exit /b 0
)
if not exist "node_modules\electron\dist\electron.exe" (
  echo Не найден лаунчер. Выполните: npm install
  pause
  exit /b 1
)
start "" "node_modules\electron\dist\electron.exe" .
