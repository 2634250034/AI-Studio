# GitHub App 交付

在 GitHub 创建自己的 GitHub App。将仓库权限设置为 Contents 和 Pull requests 的 Read and write；如果需要在「新建空白项目」里直接创建新 GitHub 仓库，还需将 Administration 设为 Read and write（仅关联已有仓库时不需要）。若要在个人账号下列出所有仓库，安装时选择 All repositories。组织仓库由对应组织安装并授权。只希望访问部分仓库时，可以限定安装范围。GitHub App 不需要接收 webhook 或用户 OAuth 回调。若要在「我的凭证」使用设备授权，请在 GitHub App 设置启用 Device Flow，并将该 App 的 Client ID 填入本机配置的 `githubApp.clientId`。

将私钥保存为项目目录之外、仅当前服务账号可读的 PEM 文件。在本机 `config.json` 的 `githubApp` 设置 `appId`、`clientId`、`installationId` 和 `privateKeyPath`。账号级导入可以将 `projects` 设为空对象。重启后，在「新建项目 → GitHub」发起设备授权，或先在「本地项目 → 我的凭证」授权。完成 GitHub 官方页面的验证后，选择可访问的仓库直接导入。导入私有仓库时，克隆使用短期安装令牌。账号令牌和绑定保存在本机受限数据目录。账号令牌过期时需要重新授权。只读仓库可以导入，推送和创建 PR 要求仓库写权限。

项目的 `origin` 必须匹配该仓库。对于尚无任何提交的空仓库（包括新建后 `auto_init: false` 的空白仓库），先通过受审核工具 `git_init_baseline` 申请人工批准，将首批明确列出的文件提交并推送到基线分支，之后即可走常规分支与 PR 流程。对于已有提交的仓库，基线分支需要带有 GitHub 的最新提交。本地使用 `studio/` 前缀创建任务分支和提交。审核卡会列出仓库、任务分支、目标分支和提交哈希。批准后，服务推送该提交并创建或复用对应 PR。若推送完成而创建 PR 失败，点击重新运行并再次批准可以重试。PR 合并由 GitHub 上的仓库成员操作。
