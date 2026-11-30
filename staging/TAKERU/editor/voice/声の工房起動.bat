@echo off
chcp 65001 > nul
title 声の工房の係（この窓を閉じると止まります）
cd /d "%~dp0"
:loop
node voice-worker.js
rem 3 は「もう動いている」。そのときは立ち上げ直さない
if %errorlevel%==3 goto end
echo 係が止まりました。30秒後に立ち上げ直します（止めたいときはこの窓を閉じる）
timeout /t 30 /nobreak > nul
goto loop
:end
timeout /t 10 > nul
