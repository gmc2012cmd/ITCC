@echo off
chcp 65001 >nul
title 一键保存并部署上线

echo ====================================================
echo 正在同步代码到 GitHub...
echo ====================================================

:: 1. 自动生成 .gitignore 防止垃圾文件上传
(
echo node_modules/
echo .workbuddy/
echo .wrangler/
echo .DS_Store
) > .gitignore

:: 2. 检查是否已初始化 git
if not exist ".git" (
    git init
    git remote add origin https://github.com/gmc2012cmd/ITCC.git
    git branch -M main
)

:: 3. 保存并推送（保留历史记录）
git add .
git commit -m "更新: 代码变动自动保存"
git push -u origin main

echo.
echo ====================================================
echo 正在部署到 Cloudflare 线上环境...
echo ====================================================

:: 4. 发布到线上网站
call npx wrangler deploy

echo.
echo ====================================================
echo 🎉 全部完成！GitHub 已同步，线上网站已更新。
echo 快去 https://home.itcc.dpdns.org 看看吧！
echo ====================================================
pause