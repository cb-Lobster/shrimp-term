# ShrimpTerm

[![CI](https://github.com/cb-Lobster/shrimp-term/actions/workflows/ci.yml/badge.svg)](https://github.com/cb-Lobster/shrimp-term/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/cb-Lobster/shrimp-term?include_prereleases&label=release)](https://github.com/cb-Lobster/shrimp-term/releases)
![license](https://img.shields.io/badge/license-MIT-green)

ShrimpTerm 是一款面向个人的 Windows SSH 工作区。可以在同一标签里分屏运行 Vim 和日志窗口，同时让助手通过独立 SSH 命令通道查询主机。命令、确认、执行状态和结果都留在对应的 AI 对话里，终端键盘继续由你使用。

## 使用

1. 在主机库搜索主机，或输入 `user@host` 后按 Enter 填写连接配置。支持分组、网格与列表、收藏和最近连接。按 `Ctrl+K` 搜索并切换已打开的标签。
2. 第一次连接时，通过可信渠道核验窗格提供的 SHA256 指纹，再点「信任并连接」。发现已记录的目标指纹变化时，应用会阻止连接；核实服务器确实更换密钥后，可在用户目录的 `known-hosts.json` 移除对应地址的旧条目，再走首次核验。
3. 点「分屏」可左右或上下打开另一条 SSH 会话。拖动分隔线调整大小。断线后点「重新连接」，在原窗格的新 Shell 继续使用，之前的滚动历史会保留。
4. 在「设置 → Agent API」配置 OpenAI 兼容接口。按 `Ctrl+Shift+A` 打开助手，例如问「根分区还剩多少空间？」。助手会执行只读检查，并把结果整理成自然语言答复。
5. 自定义 SSH 命令默认在对话中逐条确认。执行结束后，助手会整理结果，命令和原始输出可在同一对话中展开查看。点击输入框下方的权限状态，即可为当前主机设置「完全访问」。从旧版升级后，请按主机重新设置权限。命令使用提问时的 SSH 登录目标，并在远端的默认 Shell 环境执行。
6. 连接后点顶部「SFTP」浏览当前窗格对应的主机。输入绝对路径或双击文件夹，使用「上传」和「下载」传输单个文件，进度和取消按钮在面板底部。
7. 从主机库或快速切换菜单打开「常用命令」，保存、编辑或复制命令片段。终端搜索使用 `Ctrl+Shift+F`。

镜像输入仅对手动选定的窗格生效。Agent 命令使用独立 SSH exec 通道，不会写入当前终端。

## 开发与安装

需要 Node.js 20 或以上。Windows 安装包由 NSIS 生成，默认按当前用户安装。

~~~powershell
npm ci
npm start              # 构建工作区组件，运行 Electron
npm run check          # IPC 契约、TypeScript、命令执行和 SSH 回归
npm run smoke          # 隔离数据目录中的 Electron 冒烟测试（模拟 SSH 和模型）
npm run installer      # 生成 dist 中的 Windows 安装包
~~~

运行时数据位于 `%APPDATA%\ShrimpTerm`。v0.5 沿用旧主机、偏好设置和对话历史。SSH 密码和 API Key 使用 Electron safeStorage。命令卡片和输出随对应对话保存，删除对话时会一并清理已结束的命令记录。

## CI 与发布

GitHub Actions 运行静态检查、OpenSSH/Vim 集成测试及 Windows Electron 冒烟测试。推送通过检查后，运行页面会提供 Windows 安装包。推送与 `package.json` 版本匹配的 `v<版本号>` 标签后，同一套检查通过才会创建 GitHub Release 并附上安装包。

## 架构与回归

~~~text
窗口中的窗格 → xterm.js → IPC → SSH shell（带 PTY）
助手发起的操作 → SSH exec → 对话内命令卡片 → Agent 读取输出并生成答复
用户操作文件 → 同一 SSH 连接的独立 SFTP 通道 → 目录 / 传输记录
~~~

主进程持有 SSH 客户端、凭据和命令执行策略。主机库与分屏布局由 React / TypeScript / Vite 构建，xterm 实例按窗格管理。命令状态保存在发起它的对话里，断线后不会自动重放。

- **手动复现**　连接测试主机 A 后，在 Vim 插入模式留一行未保存的文字。在助手中提交磁盘查询。检查自然语言答复与命令结果出现在本次对话，Vim 模式、光标及缓冲区保持原样。
- **自动联调**　在有 OpenSSH 和 Vim 的 Linux 上运行 `npm run test:ssh`。用例创建一次性 SSH 密钥、回环监听和临时 Vim 配置，CI 中单列该测试。详见 [v0.5 开发规格](agent.md)。

## 许可

本项目使用 [MIT](LICENSE)。工作区交互参考 [NetCatty](https://github.com/binaricat/Netcatty)。虾图标来自 [Microsoft fluentui-emoji](https://github.com/microsoft/fluentui-emoji)。
