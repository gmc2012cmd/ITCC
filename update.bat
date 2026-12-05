@echo off
chcp 65001 >nul
title 一键强制覆盖 GitHub 仓库 (最终版)

echo ====================================================
echo 正在配置 Git 身份信息...
:: 在这里设置你的用户名和邮箱（随便填一个就行，只是用来做个标记）
git config --global user.name "shaohuimei"
git config --global user.email "shaohuimei@example.com"

echo 正在清理本地缓存并创建 .gitignore 过滤规则...
(
echo node_modules/
echo .workbuddy/
echo .wrangler/
echo .DS_Store
) > .gitignore

:: 清理可能残留的 git 缓存
if exist ".git" (
    rmdir /s /q ".git"
)

:: 初始化并绑定远程仓库
git init >nul
git remote add origin https://github.com/gmc2012cmd/ITCC.git

echo 正在提交文件...
git add .
git commit -m "部署: 全新 AI 聊天应用 (已忽略 node_modules)"
git branch -M main

echo.
echo 正在强制推送代码到 GitHub...
git push -f origin main

if %errorlevel% equ 0 (
    echo.
    echo ====================================================
    echo 部署成功！GitHub 上的旧文件已被彻底覆盖。
    echo 刷新网页即可查看干净的仓库。
    echo ====================================================
) else (
    echo.
    echo [错误] 推送失败！如果提示需要登录，请在弹出的窗口登录你的 GitHub 账号。
)
pause