@echo off
chcp 65001 > nul
title 声の工房の係（この窓を閉じると止まります）
cd /d "%~dp0"
node voice-worker.js
pause
