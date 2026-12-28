# GitHub App 交付

在 GitHub 创建自己的 GitHub App。将仓库权限设置为 Contents 和 Pull requests 的 Read and write，安装范围只选需要交付的仓库。GitHub App 不需要接收 webhook 或用户 OAuth 回调。若要在「我的凭证」使用设备授权，请在 GitHub App 设置启用 Device Flow，并将该 App 的 Client ID 填入本机配置的 `githubApp.clientId`。

将私钥保存为项目目录之外、仅当前服务账号可读的 PEM 文件。将 GitHub App 的 App ID、安装 ID、私钥绝对路径和项目绑定填写到本机 `config.json` 的 `githubApp`。字段分别是 `appId`、`installationId`、`privateKeyPath` 和 `projects`。每个绑定以 AI Studio 的项目 UUID 为键，值包含 `repository`（owner/repo）和 `baseBranch`（默认 main）。重启后，管理员可以从「本地项目 → 我的凭证 → 绑定 GitHub」取得设备码。将设备码填入 GitHub 官方页面并确认，然后回到平台选择项目。平台会检查项目的 GitHub origin、账号写权限和 App 安装范围。绑定结果写入本机数据目录。已通过配置绑定的项目也可直接使用相关工具。

项目的 `origin` 必须匹配该仓库，并且基线分支需要带有 GitHub 的最新提交。本地使用 `studio/` 前缀创建任务分支和提交。审核卡会列出仓库、任务分支、目标分支和提交哈希。批准后，服务推送该提交并创建或复用对应 PR。若推送完成而创建 PR 失败，点击重新运行并再次批准可以重试。PR 合并由 GitHub 上的仓库成员操作。
