@echo off
rem node scripts\bsp-site.js, using the portable Node that setup-windows.cmd
rem put in .\node when there is one, else the node on PATH.
setlocal
set "NODE=%~dp0..\node\node.exe"
if not exist "%NODE%" set "NODE=node"
"%NODE%" "%~dp0bsp-site.js" %*
exit /b %ERRORLEVEL%
