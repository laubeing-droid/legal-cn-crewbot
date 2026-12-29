# CrewBot 便携版 · Windows 10/11 x64

## 第一次打开

1. 将 crewbot-windows-x64.zip 完整解压到本机，例如用户的下载目录。不要在压缩包预览窗口中启动。内含 Node.js 26.13.1，使用系统自带的 Windows PowerShell，无需管理员权限、npm 或 DSH。
2. 双击「双击启动.cmd」。首次体验直接回车。想使用自己的 DeepSeek 模型请按 2，在隐藏输入提示中输入专用 API 密钥；如想之后配置接口，按 3。正式团队与体验团队的数据互不混用。
3. 浏览器提示登录时回到启动窗口，按 Y 并回车，回到浏览器粘贴访问口令。请及时清空剪贴板和历史记录。浏览器今后在本机保持登录，无需每次复制。请在个人 Windows 帐户下使用。
4. 选择「总管」或「审核员」开始聊天。点「交办任务」，要求「新建一份工作记录」。审批前先核对文件名和内容。完成后到「已交付」查看回执并下载。体验模式写入示例文件，不调用供应商。正式模式采用 DeepSeek Chat 兼容接口，按账户实际用量计费，模型名、地址与工具授权在「同事」中修改。
5. 关掉浏览器和启动窗口后，服务在后台继续运行。再次双击启动会复用服务。按「任务」检查待审批和未交付事项。休眠和关机期间电脑无法执行任务，重新登录后双击原入口，程序按原账本恢复。写入结果不明确的任务须先人工核对。

## 常用入口

- 离线体验.cmd 始终进入体验团队（默认 8766）。正式团队默认端口为 8765。两者只监听 127.0.0.1。若浏览器未自动打开，使用启动窗口显示的本机地址。
- 配置密钥.cmd 变更正式团队的 DeepSeek 密钥，保存后重启正式服务。密钥变量名为 DEEPSEEK_API_KEY。如已通过启动环境提供该变量，可免本机输入。更换接口时请使用不同的专用凭据，勿将 DeepSeek 密钥发给其他服务器。
- 重启正式团队.cmd 会先干净停止该团队再重新启动。停止服务.cmd 同时停止正式与体验团队。它们通过本机目录传递仅属于当前实例的停服请求，等待写入关闭；不会依靠旧 PID 强杀其他程序。更换版本、备份和恢复前先停服。
- 如需登录后自动启动，可将「双击启动.cmd」的快捷方式放入本人 Windows 启动文件夹。建议正式配置完成后再操作，移除快捷方式即可取消。启动器不会自动安装系统服务或更改防火墙。
- 验证安装.cmd 使用一次性数据目录，实测当前 Windows 用户的 DPAPI 加解密、启动、鉴权、再次打开、待审停服、重启、审批、写后校验和去重。所有 PASS 才表明该机这些项目通过。验证不触碰正式目录，不调用真实 API。

## 保存和备份

用户数据位于 %LOCALAPPDATA%\CrewBot\team\data，体验目录位于 %LOCALAPPDATA%\CrewBot\demo\data。卸载前按需保留。不要把数据库放在同步盘。Windows DPAPI 按当前用户保护同级目录的 identity.dpapi（工作台口令、记忆密钥）和 deepseek.dpapi（如有）。不要删除或公开这些文件。原身份文件缺失时，程序拒绝为现有账本重新生成密钥。同一 Windows 用户下的其他程序可能仍可读取凭据。

先停止服务，按 README 的快照命令备份 data 目录。可用 .\runtime\node.exe 代替 node。快照不含 DPAPI 文件，须单独安全保存。DPAPI 文件不保证可在其他 Windows 帐户或重装系统后解密，迁移或重装前须另行保留记忆密钥。数据目录内的聊天和工作文件不受 DPAPI 保护。保管好电脑和磁盘。

## 复验和重新打包

在 Git 检出根目录，用 Python 3.10+、Git、curl、Node 26 和 npm 执行以下命令。

```sh
node windows/verify.mjs
python3 scripts/windows-package.py
```

构建以已提交的 HEAD 为准。程序从 npm 获取 node-win-x64@26.13.1，核验 npm SHA-512、[Node.js 官方 win-x64/node.exe SHA-256](https://nodejs.org/dist/v26.13.1/SHASUMS256.txt) 和 [Node.js 原版 LICENSE](https://raw.githubusercontent.com/nodejs/node/v26.13.1/LICENSE)，按锁文件安装中继与 Tobs 可选依赖，并在当前机器运行打包目录的验证脚本。产物在 dist/crewbot-windows-x64.zip 及同名 .sha256，包内 VERSION.txt 记录构建提交。便携包没有额外的发布者签名，请从可信来源下载并核对 SHA-256。

在 Windows 解压后进入 CrewBot 目录，可在 PowerShell 运行：

```powershell
.\runtime\node.exe --version
.\runtime\node.exe windows\verify.mjs
```

还需手动验证双击启动、密钥隐藏输入、默认浏览器登录、关闭窗口后继续运行、实际账户模型请求和电脑重启后的原单续作。Linux 打包和合成测试无法验证这些 Windows 专属行为。如受组织策略限制，请联系管理员，不要关闭系统安全防护。
