@echo off
rem Set up BSP's native mode on Windows with the least possible change.
rem
rem   setup-windows.cmd [--dry-run]
rem
rem Uses only what Windows 10 1803+ and 11 include (curl.exe, tar.exe,
rem certutil), so neither PowerShell script policy nor an installer is
rem involved. It:
rem   1. checks for Microsoft Edge (or Google Chrome); it never installs one
rem   2. uses an installed Node 26 if there is one; otherwise downloads the
rem      official portable Node into .\node in this folder, checks its SHA-256,
rem      and changes nothing else (no admin, no PATH, no registry)
rem   3. installs BSP's runtime packages only (npm ci --omit=dev), without
rem      Playwright's own browsers
rem   4. adds BSP to your personal ChatGPT/Codex plugin list
rem Safe to rerun. --dry-run prints what it would do and writes nothing.
rem To undo: node scripts\install-chatgpt-plugin.js --uninstall, then delete
rem this folder.

setlocal EnableExtensions
set "NODE_VERSION=26.14.0"
set "NODE_SHA256_X64=3a86e25cddbf8d669289f91130c59ba6b0d4a0f4726a5a1d85f26ea50806920c"
set "NODE_SHA256_ARM64=0ac064b041fe012ca8f95ee97f021f1d9538bb01b891d069a26a1874d1a17c20"

set "BSP=%~dp0"
set "BSP=%BSP:~0,-1%"
set "DRY="
if /i "%~1"=="--dry-run" set "DRY=1"
if not "%~1"=="" if not defined DRY (
  echo usage: setup-windows.cmd [--dry-run]
  exit /b 2
)
if defined DRY echo Dry run: nothing will be downloaded or written.

rem --- 1. Browser -------------------------------------------------------------
set "BROWSER="
for %%P in ("%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" "%LocalAppData%\Microsoft\Edge\Application\msedge.exe") do (
  if not defined BROWSER if exist "%%~P" set "BROWSER=msedge"
)
for %%P in ("%ProgramFiles%\Google\Chrome\Application\chrome.exe" "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" "%LocalAppData%\Google\Chrome\Application\chrome.exe") do (
  if not defined BROWSER if exist "%%~P" set "BROWSER=chrome"
)
if not defined BROWSER (
  echo error: BSP needs Microsoft Edge or Google Chrome, and neither was found.
  exit /b 1
)
echo [ok] browser: %BROWSER%

rem --- 2. Node 26 -------------------------------------------------------------
set "NODE="
set "NPM="
set "NODE_DIR=%BSP%\node"
rem An earlier run's portable Node, if it is the pinned version
if exist "%NODE_DIR%\node.exe" "%NODE_DIR%\node.exe" -e "process.exit(process.versions.node==='%NODE_VERSION%'?0:1)" >nul 2>&1
if exist "%NODE_DIR%\node.exe" if not errorlevel 1 (
  set "NODE=%NODE_DIR%\node.exe"
  set "NPM=%NODE_DIR%\npm.cmd"
)
rem Else an installed Node 26
if defined NODE goto :have_node
node -e "process.exit(process.versions.node.split('.')[0]==='26'?0:1)" >nul 2>&1
if not errorlevel 1 (
  set "NODE=node"
  set "NPM=npm"
)
:have_node
if defined NODE (
  echo [ok] node: %NODE%
  goto :packages
)

set "ARCH=x64"
set "NODE_SHA256=%NODE_SHA256_X64%"
if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "ARCH=arm64"
if /i "%PROCESSOR_ARCHITEW6432%"=="ARM64" set "ARCH=arm64"
if "%ARCH%"=="arm64" set "NODE_SHA256=%NODE_SHA256_ARM64%"
set "NODE_NAME=node-v%NODE_VERSION%-win-%ARCH%"
set "NODE_URL=https://nodejs.org/dist/v%NODE_VERSION%/%NODE_NAME%.zip"
set "STAGE=%BSP%\node.partial"
set "ZIP=%STAGE%\%NODE_NAME%.zip"
if defined DRY (
  echo would download %NODE_URL%
  echo would check SHA-256 %NODE_SHA256%
  echo would unpack it to %NODE_DIR%
  set "NODE=%NODE_DIR%\node.exe"
  set "NPM=%NODE_DIR%\npm.cmd"
  goto :packages
)
for %%T in (curl.exe tar.exe certutil.exe) do (
  where %%T >nul 2>&1 || (
    echo error: %%T is missing. It is part of Windows 10 1803 and later.
    exit /b 1
  )
)
if exist "%STAGE%" rmdir /s /q "%STAGE%"
mkdir "%STAGE%" || exit /b 1
echo Downloading Node %NODE_VERSION% ^(%ARCH%^)...
curl.exe -fsSL --retry 3 -o "%ZIP%" "%NODE_URL%"
if errorlevel 1 (
  rem Behind some proxies Windows cannot reach the certificate revocation list
  curl.exe -fsSL --retry 3 --ssl-revoke-best-effort -o "%ZIP%" "%NODE_URL%"
)
if errorlevel 1 (
  echo error: could not download %NODE_URL%
  echo If you use a proxy, set HTTPS_PROXY and rerun.
  exit /b 1
)
set "GOT="
for /f "skip=1 delims=" %%H in ('certutil -hashfile "%ZIP%" SHA256') do if not defined GOT set "GOT=%%H"
if not defined GOT set "GOT=none"
set "GOT=%GOT: =%"
if /i not "%GOT%"=="%NODE_SHA256%" (
  echo error: the Node download failed its checksum ^(got %GOT%^). Nothing was installed.
  rmdir /s /q "%STAGE%"
  exit /b 1
)
tar.exe -xf "%ZIP%" -C "%STAGE%" || exit /b 1
if exist "%NODE_DIR%" rmdir /s /q "%NODE_DIR%"
move "%STAGE%\%NODE_NAME%" "%NODE_DIR%" >nul || exit /b 1
rmdir /s /q "%STAGE%"
set "NODE=%NODE_DIR%\node.exe"
set "NPM=%NODE_DIR%\npm.cmd"
"%NODE%" -v >nul 2>&1
if errorlevel 1 (
  echo error: Windows would not run %NODE%.
  echo Your organization may block programs in your user folder. Ask IT to
  echo install Node %NODE_VERSION:~0,2% ^(or run: winget install OpenJS.NodeJS.LTS^), then rerun.
  exit /b 1
)
echo [ok] node: %NODE%

:packages
rem --- 3. Runtime packages ----------------------------------------------------
rem The portable Node is first on PATH for this window only, for npm's scripts
if exist "%NODE_DIR%\node.exe" set "PATH=%NODE_DIR%;%PATH%"
set "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1"
if defined DRY (
  echo would run in %BSP%: npm ci --omit=dev  ^(PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1^)
) else (
  pushd "%BSP%"
  call "%NPM%" ci --omit=dev --no-audit --no-fund
  if errorlevel 1 (
    popd
    echo error: npm ci failed. If you use a proxy, set HTTPS_PROXY and rerun.
    exit /b 1
  )
  popd
  echo [ok] packages
)

rem --- 4. ChatGPT / Codex plugin ----------------------------------------------
set "CANRUN="
if "%NODE%"=="node" set "CANRUN=1"
if exist "%NODE%" set "CANRUN=1"
if defined DRY (
  if defined CANRUN "%NODE%" "%BSP%\scripts\install-chatgpt-plugin.js" --dry-run
  if not defined CANRUN echo would run: node scripts\install-chatgpt-plugin.js
) else (
  "%NODE%" "%BSP%\scripts\install-chatgpt-plugin.js"
  if errorlevel 1 exit /b 1
)

echo.
echo BSP is set up. Next:
echo   1. Create a site file, .env.^<site^>, as in README.md "Native mode". Include
echo      BSP_RUNTIME=native
if "%BROWSER%"=="chrome" echo      BSP_BROWSER_CHANNEL=chrome
echo   2. Restart the ChatGPT desktop app and install bsp from Plugins ^> Personal.
echo   3. Run BSP commands with: scripts\bsp-site.cmd ^<command^>
exit /b 0
