@echo off
rem Doble clic para desplegar en Docker Desktop. Opciones en scripts\deploy.js
cd /d "%~dp0"
node scripts\deploy.js %*
set RESULT=%ERRORLEVEL%
pause
exit /b %RESULT%
