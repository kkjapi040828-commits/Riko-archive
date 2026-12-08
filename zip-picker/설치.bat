@echo off
title ZIP picker helper - install
echo.
echo  Registering the helper program for mp3 convert, virus scan and audio download.
echo  No admin rights needed. Applies to this Windows user only.
echo.
cd /d "%~dp0downloader"
python install_host.py
if errorlevel 1 echo.
if errorlevel 1 echo  Install failed. Please tell Claude the message above.
echo.
pause
