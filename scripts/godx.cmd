@echo off
setlocal
node "%~dp0..\bin\godx.mjs" %*
exit /b %ERRORLEVEL%
