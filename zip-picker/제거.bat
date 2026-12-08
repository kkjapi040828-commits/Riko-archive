@echo off
title ZIP picker helper - uninstall
echo.
echo  Removing the helper program registration. Downloaded files are kept.
echo.
cd /d "%~dp0downloader"
python install_host.py --uninstall
echo.
pause
