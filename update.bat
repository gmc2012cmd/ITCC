@echo off
chcp 936 >nul
setlocal enabledelayedexpansion
title 一键保存并部署上线
cd /d "%~dp0"

set "PUSH_STATE=0"
set "DEPLOY_OK=0"
set "PROXY_URL="
set "NET_OK=0"

echo ====================================================
echo   保存代码  -^>  同步 GitHub  -^>  部署 Cloudflare
echo ====================================================
echo.

where git >nul 2>nul
if errorlevel 1 (
    echo [错误] 没找到 git，请先安装 Git for Windows。
    goto :finish
)
where npx >nul 2>nul
if errorlevel 1 (
    echo [错误] 没找到 npx，请先安装 Node.js。
    goto :finish
)

rem ---------------- 1. 生成 .gitignore ----------------
(
echo node_modules/
echo .workbuddy/
echo .wrangler/
echo .DS_Store
) > .gitignore

rem ---------------- 2. 仓库初始化 ----------------
if not exist ".git" (
    git init >nul 2>nul
    git checkout -b main >nul 2>nul
    echo [git] 首次初始化仓库完成
)
git remote get-url origin >nul 2>nul
if errorlevel 1 (
    git remote add origin https://github.com/gmc2012cmd/ITCC.git
    echo [git] 已添加远程仓库地址
)

rem ---------------- 3. 本地提交 ----------------
echo [1/3] 保存本地改动...
git add -A
git diff --cached --quiet
if errorlevel 1 (
    git commit -m "更新: 代码变动自动保存" >nul 2>nul
    if errorlevel 1 (
        echo       提交失败，可忽略，继续部署
    ) else (
        echo       已提交本次改动
    )
) else (
    echo       没有新改动，跳过提交
)

rem ---------------- 4. 同步 GitHub ----------------
echo.
echo [2/3] 同步到 GitHub...

call :probe_proxy
if not "%PROXY_URL%"=="" (
    set "HTTP_PROXY=%PROXY_URL%"
    set "HTTPS_PROXY=%PROXY_URL%"
    echo       检测到本地代理 %PROXY_URL%，本次临时启用
)

if "%PROXY_URL%"=="" call :check_net

if "%NET_OK%"=="0" if "%PROXY_URL%"=="" (
    echo       [跳过] 连不上 github.com，本次不做同步，本地改动不会丢
    echo              开启代理或 VPN 后重跑本脚本，会自动恢复同步
    set "PUSH_STATE=2"
)

if "%PUSH_STATE%"=="0" (
    git push -u origin main > "%TEMP%\aitcc_push.log" 2>&1
    if errorlevel 1 (
        echo       [失败] GitHub 同步没成功
        type "%TEMP%\aitcc_push.log"
        echo.
        call :explain_push_fail
    ) else (
        echo       [成功] 代码已同步到 GitHub
        set "PUSH_STATE=1"
    )
)

rem ---------------- 5. 部署到 Cloudflare ----------------
echo.
echo [3/3] 部署到 Cloudflare...
call npx wrangler deploy
if errorlevel 1 (
    echo.
    echo       [失败] 部署没完成，请查看上面的报错
) else (
    set "DEPLOY_OK=1"
    echo.
    echo       [成功] 已发布到线上
)

rem ---------------- 6. 汇总 ----------------
echo.
echo ====================================================
if "%DEPLOY_OK%"=="1" (
    echo   线上网站 : https://home.itcc.dpdns.org
) else (
    echo   线上网站 : 部署未完成
)

if "%PUSH_STATE%"=="1" (
    echo   GitHub   : 已同步
)
if "%PUSH_STATE%"=="2" (
    echo   GitHub   : 已跳过，网络不通，改动已保存在本地
)
if "%PUSH_STATE%"=="0" (
    echo   GitHub   : 同步失败，改动已保存在本地
)
echo ====================================================

:finish
echo.
pause
endlocal
exit /b


rem ================== 子程序 ==================

:probe_proxy
set "NS_TMP=%TEMP%\aitcc_netstat.txt"
netstat -ano > "%NS_TMP%" 2>nul
for %%P in (7890 7891 7897 10808 10809 1080 20171) do (
    if not defined PROXY_URL (
        findstr /C:":%%P " "%NS_TMP%" | findstr /C:"LISTENING" >nul 2>nul && set "PROXY_URL=http://127.0.0.1:%%P"
    )
)
del "%NS_TMP%" >nul 2>nul
goto :eof

:check_net
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='SilentlyContinue';$c=New-Object Net.Sockets.TcpClient;try{$a=$c.BeginConnect('github.com',443,$null,$null);if($a.AsyncWaitHandle.WaitOne(4000)){$c.EndConnect($a);$c.Close();exit 0}}catch{};exit 1" >nul 2>nul
if not errorlevel 1 set "NET_OK=1"
goto :eof

:explain_push_fail
findstr /I /C:"Authentication failed" /C:"could not read Username" /C:"Permission denied" /C:"403" "%TEMP%\aitcc_push.log" >nul 2>nul
if not errorlevel 1 (
    echo       ^> 原因: GitHub 认证失败，令牌可能已过期，重新登录后再试
    goto :eof
)
findstr /I /C:"rejected" /C:"non-fast-forward" /C:"fetch first" "%TEMP%\aitcc_push.log" >nul 2>nul
if not errorlevel 1 (
    echo       ^> 原因: 远端有新的提交，本地落后，请先运行 git pull --rebase
    goto :eof
)
findstr /I /C:"Could not connect" /C:"Failed to connect" /C:"handshake" /C:"resolve host" /C:"Connection was reset" /C:"timed out" "%TEMP%\aitcc_push.log" >nul 2>nul
if not errorlevel 1 (
    echo       ^> 原因: 网络连不上 GitHub，开启代理或 VPN 后重跑本脚本
    goto :eof
)
echo       ^> 原因未知，请把上面的报错发给开发者
goto :eof
