# OpenDesign TV 桌面端正式发版

以下用 `0.1.1` 举例。换版本时，把示例中的 `0.1.1` 改成目标版本。命令从仓库根目录执行，使用已登录且有仓库权限的 GitHub CLI。安装包由 GitHub Actions 构建、整理和上传。

## 首次启用审批环境

**合并前，管理员须先建好下表前三个受保护环境并填入对应的 Secrets。** 缺少环境或规则不符合要求时，预检会在申请审批前停止，签名候选、正式发布、同步及技能发布将无法运行。无签名构建和预演仍可运行。

1. 仓库管理员在 GitHub 的 Settings → Environments 创建下表前三个环境。每个环境的 Deployment branches and tags 选 Selected branches and tags，只添加类型为 Branch 的 `main`，不加 tag。Required reviewers 指定发布负责人（建议与现有 `windows-signing` 相同）或指定的独立审批人。建议禁止自审和管理员绕过，确保触发人之外有可用审批人。审批前核对 SHA、候选运行、目标渠道和具体操作，生产操作另需发布负责人逐项授权及公司审批。
2. 合并前，确认保护规则生效，再从现有 Apple 签名和公证凭据来源、仓库的 R2 发布及飞书 Secrets 配置下表中的同名项。技能发布使用单独签发的密钥。旧工作流运行结束前保留其访问权限。
3. **保留组织级 `APPLE_TEAM_ID` 及本仓库的访问权限。** Mac 验签和测试渠道同步必须使用同一个 Team ID。手动运行可读取组织级值。通过 `workflow_call` 调用的工作流不会自动继承组织 Secrets，因此在 `desktop-production-release` 也配置同值，确保测试渠道生成的 `install.sh` 使用正确的签名身份。变更团队时同步更新两处。
4. 合并后，等旧版运行结束，不要重跑旧版工作流，轮换签名、公证、R2 及通知凭据。删除迁入环境的仓库级旧副本，并仅撤销本仓库对表中四项 Apple 签名及公证凭据的组织级访问。清理自建 Mac 的历史签名材料，限定其运行无发布凭据的测试，使用一次性 VM 或快照重置。
5. 先验证非 main 签名请求被拒绝，预演无审批和写入。实际签名、缓存写入、发布及同步分别获得授权后再验证。

| Environment | 环境 Secrets | 允许的用途 |
| --- | --- | --- |
| `macos-signing` | `APPLE_SIGNING_CERTIFICATE_BASE64`、`APPLE_SIGNING_CERTIFICATE_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD` | main 的 Mac 测试签名、正式签名和公证 |
| `desktop-production-release` | `CLOUDFLARE_R2_RELEASES_AK`、`CLOUDFLARE_R2_RELEASES_SK`、与组织级一致的 `APPLE_TEAM_ID`，启用通知时另放 `FEISHU_DESKTOP_NOTIFY_WEBHOOK` 和可选的 `FEISHU_DESKTOP_NOTIFY_SECRET` | GitHub 草稿、替换、发布和 R2 同步。只有同步作业使用 R2 凭据 |
| `skills-production-release` | `CLOUDFLARE_R2_SKILLS_AK`、`CLOUDFLARE_R2_SKILLS_SK` | 仅限 [技能目录](SKILL_MARKETPLACE.md) 的 `open-tv/skills/`。先确认权限不能写桌面更新路径，无法隔离时暂停发布 |
| `windows-signing`（已有） | `CERTUM_EMAIL`、`CERTUM_OTP` | 保持 main 和人工审批限制，核对 `WINDOWS_SIGNER=ssign`、`WINDOWS_PUBLISHER` |

不要把缓存写密钥放入签名环境。保留 `ci-cache-write` 的 main 限制及 `CLOUDFLARE_R2_CI_CACHE_WRITE_AK`、`CLOUDFLARE_R2_CI_CACHE_WRITE_SK`、`CLOUDFLARE_R2_CI_CACHE_BUCKET`、`CLOUDFLARE_R2_CI_CACHE_URL`。如未配置仓库级 `CLOUDFLARE_R2_CI_CACHE_PUBLIC_ORIGIN`，保留仓库级只读凭据 `CLOUDFLARE_R2_CI_CACHE_READ_AK`、`CLOUDFLARE_R2_CI_CACHE_READ_SK` 和缓存桶、端点配置，确保测试档和签名档均能访问。只有预热任务写入 release 缓存。锁文件、媒体配方变更合入 main 时自动检查缓存。首次迁移需从 main 手动运行 Cache maintenance，关闭 `prune_closed_pr_caches`，启用 `warm_media_cache` 和 `warm_electron_cache`。检查四个平台的上传或命中日志，再在候选包日志核对原生平台和架构、SHA-256、媒体源记录及签名作业的 npm 命中情况。切换 Apple 芯片的 `macos-15` 和 `macos-26` 应复用缓存，两个系统的 FFmpeg 和 FFprobe 均应通过 `vtool` 的 `minos 12.0` 校验。

## 只下载单平台测试包

在可信分支上运行以下命令。将 `test_platform` 设为 `windows`（默认）、`mac-arm64` 或 `linux`，只构建所选平台。同一个非 main 分支再次触发会取消旧候选构建，包括其他平台。main 的每次构建独立运行。

```sh
gh workflow run desktop-candidate.yml -R github.com/nexu-io/opendesign-tv --ref "$(git branch --show-current)" \
  -f profile=test -f test_platform=windows -f api_env=test
```

在 Actions 运行页下载以 `test-` 开头的产物。Windows 测试包不签名、无需审批。Mac 测试包必须改用 `--ref main`，要求 `sign=true` 和 `macos-signing` 审批，使用 Developer ID 签名，跳过公证。测试档忽略 `include_mac_x64`、`include_linux` 和 `notarize`。首次启动可能出现系统拦截提示，请参阅运行摘要。

`profile` 控制打包流程，`api_env` 独立控制应用连接的环境，默认仍为 `prod`。单平台测试包不能用于发布。以下步骤使用默认的 `profile=release`。

## 1. 通过普通 PR 改桌面端版本

从最新的 `main` 新建分支，执行以下命令。

```sh
(cd desktop && npm version 0.1.1 --no-git-tag-version)
git diff -- desktop/package.json desktop/package-lock.json
```

确认 `desktop/package.json` 的 `version`、`desktop/package-lock.json` 的顶层 `version` 和 `packages[""].version` 一致。把两个文件提交到同一个 PR。合入 `main` 后再打包，记下要发布的提交 SHA。此时不要创建 tag。

## 2. 在 main 上打候选包

```sh
gh workflow run desktop-candidate.yml -R github.com/nexu-io/opendesign-tv --ref main -f include_mac_x64=true
```

[Desktop candidates](https://github.com/nexu-io/opendesign-tv/actions/workflows/desktop-candidate.yml) 默认启用 macOS 签名和公证，默认 `api_env=prod`。正式版必须显式启用 Intel Mac 构建。测试环境包用 `-f api_env=test`，仅供测试，**不要用于正式发版**。

桌面包默认提供 Pricing，无需传入开关。正式发版前请核对运行标题中的 `release · prod`。各平台的冒烟测试会从侧边栏打开 `/pricing` 并返回首页，不会下单或支付。macOS 和 Windows 的截图中可查看 `*-pricing.png`。

用下面的命令找到刚触发的构建。核对 `headSha` 和运行链接，等 `conclusion` 为 `success`，复制该行的 `databaseId` 作为候选构建的 run ID。

```sh
gh run list -R github.com/nexu-io/opendesign-tv --workflow desktop-candidate.yml --branch main \
  --limit 5 --json databaseId,headSha,conclusion,url
```

## 3. 从候选包发布或创建草稿

### 准备飞书更新摘要

发布前，在 GitHub Release 草稿正文或 `notes_path` 指向的发布说明中加入下面的区块。用 3–6 条中文短句告诉使用者这次能做什么、修复了什么。每条写在一行，最多 60 个字符，不写 PR 号、提交号、运行号或内部问题编号。保留中间单独的 `<!--` 和 `-->`，这样 GitHub 页面也会隐藏列表内容。

```markdown
<!-- feishu-summary -->
<!--
- 创作时可以在后台下载更新，退出应用时自动安装。
- 画布支持一次生成 1、2 或 4 张图片或视频。
- 修复了多个节点同时完成时部分结果丢失的问题。
-->
<!-- /feishu-summary -->
```

摘要区块缺失、没有列表项或清理后为空时，卡片提取「新功能与改进」「问题修复」中每个列表项开头的加粗文字。没有中文条目时，取 “What's new” 和 “Fixes” 中的加粗开头。纯修复版本也请填写摘要，或给每条修复加上简短的加粗开头（如 `- **修复了导出时的画幅错误。** 详情……`）。普通列表项不会自动提取。

含工程链接的摘要条目会被整条跳过，其他 Markdown 链接只保留文字。超出条数或长度时，卡片会截短摘要并附上「查看完整说明」。没有可用条目时，直接链接到发布说明。

仓库 Actions 变量 `FEISHU_DESKTOP_NOTIFY_ENABLED` 设为 `true` 且已配置 Secret `FEISHU_DESKTOP_NOTIFY_WEBHOOK` 时，发布通知才会发送。机器人启用签名校验时还需 Secret `FEISHU_DESKTOP_NOTIFY_SECRET`。手动同步需另选 `notify=true`。

要预览卡片，请按第 4 节用已发布的 tag 预演 `release-sync.yml`。在运行摘要或 `desktop-release-preview` 产物的 `card.json` 中核对卡片。预演不会发送通知，下载按钮指向 GitHub，实际同步成功后指向 R2。下方 `desktop-release.yml` 的发布预演不会生成卡片。

### 在 CI 内发布并同步

将 `RUN_ID` 设为成功的 main 候选运行 ID，从 main 触发。以下命令先预演，核对摘要中的提交和文件并获得发布批准后才将 `dry_run` 改为 `false`。预演不会创建 Release，也不会调用同步工作流。实际发布和后续同步分别使用 `desktop-production-release`，请依次查看两项作业的审批状态。

```sh
gh workflow run desktop-release.yml -R github.com/nexu-io/opendesign-tv --ref main \
  -f candidate_run_id="$RUN_ID" -f tag=v0.1.1 -f publish_and_sync=true -f dry_run=true
```

正式草稿、自动发布和同版本替换均要求 main 候选的两种 Mac 完成公证、Windows 通过签名校验。创建时会同时检查带 v 和不带 v 的标签及草稿，不能用另一种写法重复发布同一版本。CI 下载候选产物、校验并合并更新清单，上传全部附件后发布，再直接调用同一次运行中的 `sync` 作业。无需本地搬运安装包或手动发布。飞书通知仍受仓库开关和 Webhook 配置控制。

仅在明确批准替换当前 Latest 版本时追加 `-f replace_existing=true`。这会移动 tag 并删除原附件，替换成功后才同步。同步失败时按第 4 节单独重试同步，勿重复替换。需要发送通知时显式传 `-f notify=true`，先确认此前没有发出。

### 保留草稿供人工核对

运行下面的命令，按提示粘贴上一步的 run ID。若有已合入 `main` 的发布说明，在命令末尾追加 `-f notes_path=仓库内相对路径`。只想预演时改用 `-f dry_run=true`，不会创建草稿。

```sh
printf 'Desktop candidates run ID: '
read -r RUN_ID
gh workflow run desktop-release.yml -R github.com/nexu-io/opendesign-tv --ref main \
  -f candidate_run_id="$RUN_ID" -f tag=v0.1.1 -f prerelease=false -f dry_run=false
```

等[创建草稿的工作流](https://github.com/nexu-io/opendesign-tv/actions/workflows/desktop-release.yml)成功，在 [Releases](https://github.com/nexu-io/opendesign-tv/releases) 打开草稿。核对 tag、候选构建的目标提交和发布说明。默认不构建 Linux 时，应有以下 11 个资产。

```text
OpenDesign-TV-0.1.1-mac-arm64.dmg
OpenDesign-TV-0.1.1-mac-arm64.zip
OpenDesign-TV-0.1.1-mac-arm64.zip.blockmap
OpenDesign-TV-0.1.1-mac-x64.dmg
OpenDesign-TV-0.1.1-mac-x64.zip
OpenDesign-TV-0.1.1-mac-x64.zip.blockmap
OpenDesign-TV-0.1.1-win-x64-setup.exe
OpenDesign-TV-0.1.1-win-x64-setup.exe.blockmap
latest-mac.yml
latest.yml
SHA256SUMS.txt
```

草稿和刚发布的 Release 暂时保留全套文件，供同步工作流下载和校验。**已安装原版 0.1.0 的用户仍从 GitHub 检查更新。清理更新文件后，原版 0.1.0 无法再自动升级，请从 [Releases](https://github.com/nexu-io/opendesign-tv/releases/latest) 手动下载安装新版。** 从 0.1.1 起，客户端只从 R2 检查更新。

## 4. 确认发布和 R2 同步

使用 CI 自动发布时直接查看同一次运行的 `sync` 作业。若选择保留草稿，在草稿中勾选「Set as the latest release」，确认未勾选预发布，再点「Publish release」。发布事件来自 tag。Request desktop sync 仅提交同步请求，随后请查看 main 上另一次需要审批的 [Sync desktop release](https://github.com/nexu-io/opendesign-tv/actions/workflows/release-sync.yml)。

确认对应 tag 的运行成功，并在摘要中核对 R2 已更新。正式版文件位于 `stable/0.1.1/`。同步还会更新 `stable/latest.json`、两个更新源 `stable/latest-mac.yml` 和 `stable/latest.yml`，以及 `stable/latest/` 下的三个固定下载地址。

正式版和测试版分别在 R2 的 `opentv/desktop/stable/<版本号>/` 和 `opentv/desktop/test/<版本号>/` 保留全套文件，包括更新清单、Mac ZIP、所有 blockmap 和 `SHA256SUMS.txt`。工作流逐个核对版本文件的公网响应和大小，完成本次 R2 写入后，将安装包的 SHA-256 写入 GitHub Release 正文末尾（已有校验段落会更新），再删除 GitHub 上的更新文件和校验清单。核对 GitHub 附件只剩 Apple 芯片 DMG、Intel DMG、Windows setup.exe，以及构建 Linux 时的 AppImage。

自动同步缺少 R2 配置或未确认写入成功时会报错，不清理附件、不发通知。此时 GitHub Release 已发布，修复配置后单独重试同步。未请求通知的手动补写缺配置时仍可跳过 R2。仓库 Actions 变量 `DESKTOP_RELEASE_PRUNE=false` 可关闭自动发布和手动同步时的正文更新与清理。手动同步也可单次传 `-f prune_github=false`。两处默认均开启。

### 预演、重跑与补写

先用以下命令预演，在运行摘要核对从 R2 补取的文件和计划从 GitHub 删除的附件。预演不会写入 R2、修改 Release 或发送通知。确认后将 `dry_run` 改为 `false` 重跑。

```sh
gh workflow run release-sync.yml -R github.com/nexu-io/opendesign-tv --ref main \
  -f tag=v0.1.1 -f dry_run=true -f notify=false
```

清理中断也可重跑。工作流从 GitHub 读取仍在的附件，从 R2 对应版本目录补取缺少的校验清单和更新文件，并按 `SHA256SUMS.txt` 校验全套文件。若版本目录缺少所需文件或校验失败，先查明原因并从原候选构建恢复缺失文件。补写历史版本不会把较新的渠道指针退回。

## 5. 从公网验证更新源和下载地址

在同一个终端中依次执行。两份清单都应返回 HTTP 200 和 `Cache-Control: no-cache`。核对 `version` 为 `0.1.1`，每个 `url` 和顶层 `path` 都以 `0.1.1/` 开头。Mac 清单应先列 x64 ZIP，再列 arm64 ZIP。

```sh
base=https://releases.open-design.ai/opentv/desktop/stable
version=0.1.1
for feed in latest-mac.yml latest.yml; do
  curl --suppress-connect-headers -fsSi "$base/$feed" | grep -Ei '^(HTTP/|cache-control:|version:|path:| *- url:)'
done
```

三个固定地址都应返回 HTTP 200。核对 `Content-Disposition` 中的文件名包含目标版本，例如 `OpenDesign-TV-0.1.1-mac-arm64.dmg`。

```sh
for suffix in mac-arm64.dmg mac-x64.dmg win-x64-setup.exe; do
  curl --suppress-connect-headers -fsSI "$base/latest/OpenDesign-TV-$suffix" | grep -Ei '^(HTTP/|content-disposition:)'
done
```

分别请求两个 ZIP 的第一个字节。应返回 HTTP 206 和 `Content-Range: bytes 0-0/文件总字节数`。如果返回 200，说明服务器没有按范围响应。

```sh
for arch in arm64 x64; do
  curl --suppress-connect-headers -fsS --range 0-0 --max-filesize 1024 -D - -o /dev/null \
    "$base/$version/OpenDesign-TV-$version-mac-$arch.zip" | grep -Ei '^(HTTP/|content-range:)'
done
```

## 6. 在 Mac 上验证自动升级

将已签名、版本号低于目标版本且使用 R2 的正式包放到「应用程序」目录。按 ⌘Q 完全退出后，联网重新打开。原版 0.1.0 需先手动升级，无法用于这项验证。

客户端从 R2 后台下载。打开项目并编辑画布，记下改动。看到更新就绪的静音通知后忽略它，按 ⌘Q 完全退出（仅关闭窗口不会退出）。等安装完成后重新打开，在「关于」中核对版本，再回到原画布确认改动已保存。

未授权通知时，后台更新就绪后，打开应用菜单，确认「重启以安装」和目标版本只出现一次。也可用「检查更新」确认已就绪，选择「稍后」再退出。若没有发现更新，核对当前版本、正式包标识、对应更新源和 ZIP 是否可访问。

## 同版本重出

[#333](https://github.com/nexu-io/opendesign-tv/pull/333) 已合入。仅在明确批准覆盖已发布的 Latest 版本时使用 `replace_existing=true`。先用 `dry_run=true` 预演并核对新旧 SHA 和资产清单。实际替换会强制移动 tag 并删除旧资产，下载可能短暂中断。相同版本号不会触发客户端自动升级。

即使旧 Release 已清理，替换流程也会用新候选构建重新生成并校验全套文件，临时上传到 GitHub。替换成功后不会触发新的发布事件。选中 `publish_and_sync` 时，CI 将替换授权传给同步作业。否则，核对 GitHub 资产后按下方命令手动同步。只在获批替换时传 `replace_existing=true`，并确认 GitHub 上的附件完整。普通补写默认拒绝覆盖同版本的不同内容。确认正文校验值已更新、附件已清理，随后重复第 5 步。若替换中断，先按日志核对 tag 和缺失的资产，修复后再同步。

```sh
gh workflow run release-sync.yml -R github.com/nexu-io/opendesign-tv --ref main \
  -f tag=v0.1.1 -f replace_existing=true -f dry_run=false -f notify=false
```

## 分批推送与退回

在 `release-sync.yml` 中用 `staging_percentage` 指定 1–100 的整数百分比，留空即全量。以下两种操作都只读写 R2，不修改 GitHub，也不发送通知。先用默认的 `dry_run=true` 预演，核对后再指定 `-f dry_run=false`。测试渠道传 `-f pointer_channel=test`。

- 仅调整当前版本的分批比例，传 `-f feeds_only=true -f tag=v0.1.1 -f staging_percentage=10`。工作流依据当前 `latest.json` 和版本目录的 `SHA256SUMS.txt` 核对两份清单，只改渠道根目录的清单，无需下载安装包。
- 退回已有版本，传 `-f rollback_to=0.1.0`，不传 tag 和百分比。工作流从目标版本目录下载并校验全套文件，恢复 `latest.json`、固定下载地址和全量更新清单。已升级的客户端不会自动降级，仍需发布更高版本修复。
