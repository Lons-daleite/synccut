@echo off
setlocal
if not exist "%~dp0SyncCut\release\current\SyncCut.exe" (
 echo Current application package is missing.
 pause
 exit /b 1
)
start "" "%~dp0SyncCut\release\current\SyncCut.exe" %*