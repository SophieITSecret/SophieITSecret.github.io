@echo off
chcp 65001 > nul
title 組み場の係（週刊MSニュース。この窓を閉じると止まります）
cd /d "%~dp0"
node show.js
pause
