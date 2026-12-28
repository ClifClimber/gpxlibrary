@echo off
rem Doble clic para desplegar en Docker Desktop. Opciones: desplegar.cmd -Comprobar, -Actualizar, -Volver...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\desplegar.ps1" %*
set RESULT=%ERRORLEVEL%
pause
exit /b %RESULT%
