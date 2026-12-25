@echo off
cd /d "C:\Users\Raimi\BuatApaHarini"
if not exist "data" mkdir "data"

netstat -ano | findstr ":3001 " | findstr "LISTENING" >nul 2>&1
if %errorlevel%==0 (
  exit /b 0
)

echo [%date% %time%] Starting BuatApaHarini server...>> "C:\Users\Raimi\BuatApaHarini\data\server.log"
"C:\Program Files\nodejs\node.exe" "C:\Users\Raimi\BuatApaHarini\server\index.js" >> "C:\Users\Raimi\BuatApaHarini\data\server.log" 2>&1
