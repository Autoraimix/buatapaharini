@echo off
echo Restarting BuatApaHarini background server on port 3001...
powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue; foreach ($row in $c) { Stop-Process -Id $row.OwningProcess -Force -ErrorAction SilentlyContinue }"
timeout /t 1 /nobreak >nul
wscript.exe "C:\Users\Raimi\BuatApaHarini\tools\autostart\start-silent.vbs"
echo BuatApaHarini restarted in the background. Log: C:\Users\Raimi\BuatApaHarini\data\server.log
