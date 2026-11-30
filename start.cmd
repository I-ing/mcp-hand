@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
title Gemini Hand Open

rem ---- locate Node.js: system PATH -> local .runtime -> auto download from mirror ----
set "NODE_EXE="
where node >nul 2>nul
if not errorlevel 1 (
  node -v >nul 2>nul
  if not errorlevel 1 set "NODE_EXE=node"
)
if not defined NODE_EXE if exist ".runtime\node\node.exe" set "NODE_EXE=%~dp0.runtime\node\node.exe"

if not defined NODE_EXE (
  echo [setup] Node.js not found. Auto-download from mirror site...
  call :install_node
  if errorlevel 1 (
    echo [ERROR] Failed to prepare Node.js automatically. Please install Node 20.10+ / 22 LTS manually: https://nodejs.org/
    pause
    exit /b 1
  )
  set "NODE_EXE=%~dp0.runtime\node\node.exe"
)

echo ==================================================
echo   Gemini Hand Open - local MCP bridge starting...
echo   Browser will open automatically when ready.
echo ==================================================
echo.

call "%NODE_EXE%" "client\daemon.mjs" --open
set "EXIT_CODE=%errorlevel%"
echo.
echo [exit code %EXIT_CODE%] Press any key to close.
pause
endlocal
exit /b 0

:install_node
set "NODE_VERSION=v22.14.0"
set "ARCH_SUFFIX=win-x64"
if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "ARCH_SUFFIX=win-arm64"
set "PKG_NAME=node-%NODE_VERSION%-%ARCH_SUFFIX%"
set "RUNTIME_DIR=%~dp0.runtime\"
set "ZIP_FILE=%RUNTIME_DIR%%PKG_NAME%.zip"

if not exist "%RUNTIME_DIR%" mkdir "%RUNTIME_DIR%"

rem try npmmirror API mirror first, then npmmirror web mirror, then nodejs.org official
set "PS_DL=$ProgressPreference='SilentlyContinue'; $urls=@('https://registry.npmmirror.com/-/binary/node/%NODE_VERSION%/%PKG_NAME%.zip','https://npmmirror.com/mirrors/node/%NODE_VERSION%/%PKG_NAME%.zip','https://nodejs.org/dist/%NODE_VERSION%/%PKG_NAME%.zip'); foreach($u in $urls){ try { Write-Host ('[setup] downloading ' + $u); Invoke-WebRequest -UseBasicParsing -Uri $u -OutFile '%ZIP_FILE%' -TimeoutSec 600; if((Get-Item '%ZIP_FILE%').Length -gt 10MB){ Write-Host '[setup] download OK'; break } } catch { Write-Host ('[setup] failed: ' + $_.Exception.Message) } }"
powershell -NoProfile -ExecutionPolicy Bypass -Command "%PS_DL%"
if not exist "%ZIP_FILE%" exit /b 1

powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; if(Test-Path '%RUNTIME_DIR%node'){ Remove-Item -Recurse -Force '%RUNTIME_DIR%node' }; Expand-Archive -Force -Path '%ZIP_FILE%' -DestinationPath '%RUNTIME_DIR%'; Rename-Item -Path (Join-Path '%RUNTIME_DIR%' '%PKG_NAME%') -NewName 'node'"
if errorlevel 1 exit /b 1
if not exist "%RUNTIME_DIR%node\node.exe" exit /b 1

"%RUNTIME_DIR%node\node.exe" -v >nul 2>nul
if errorlevel 1 exit /b 1
del "%ZIP_FILE%" >nul 2>nul
echo [setup] Node.js %NODE_VERSION% ready at .runtime\node
exit /b 0
