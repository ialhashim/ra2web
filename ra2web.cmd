@echo off
rem Starts the ra2web host and opens its page. Close this window to stop the host and its games.
cd /d "%~dp0"
title ra2web host
set RA2WEB_OPEN=1
if exist bin\node.exe (bin\node.exe server\server.mjs) else (node server\server.mjs)
pause
