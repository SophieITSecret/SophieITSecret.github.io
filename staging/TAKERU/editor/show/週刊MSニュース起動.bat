@echo off
chcp 65001 > nul
title 週刊MSニュースの係（この窓を閉じると止まります）
cd /d "%~dp0"
node show.js
pause
