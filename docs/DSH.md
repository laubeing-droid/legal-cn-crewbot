# 可选接入：DeepSeek Harness

胖蹲本体、聊天、群聊、任务账和直连 API 不依赖 DSH。只有明确选 `backend: "dsh"` 的岗位才调用它；默认关闭。当前接入限一轮文本应答，不是 DSH 桌面插件，不使用云电脑，也不做写文件、发消息或其他有外部副作用的代理动作。

## 已验什么

- 实装并查过官方 npm 包 `@deepseek-ai/dsh@0.2.2-rc.5` 的版本和 `headless --help`。
- Linux 云开发机用实际 DSH、Node 24 和 `bubblewrap`，配置测试密钥、只连合成的本机 Messages SSE 服务，完成一轮。抓到恰好一条模型 POST、请求没有工具声明、返回 `DSH_LOOPBACK_OK`。没有接真实模型、真密钥、真实账号或真实材料。
- 合成子进程另外验证：关闭时拒绝启动、包版本核对、固定命令与 stdin、不传胖蹲令牌及其他密钥、取消等到本地进程退出、超时、隐藏诊断、限制输出、拒绝符号链接工作目录。
- **未验 Windows 真机 DSH、WSL2、真实模型、跨设备网络。** rc.5 的加载器需要原生扩展；在 Windows 不以 Node 权限开关假装有操作系统隔离。Windows 主应用照常直连 API，待有单独隔离环境再启用 DSH。

## Linux 选配启动

前置：Node 24、可运行的 `/usr/bin/bwrap`（系统允许用户命名空间）、全新的独立目录。不得把 DS Bot 的现有配置、仓库、卷宗或生产密钥放进这个目录。以下只适用于已授权的安装环境：

```sh
export PANGDUN_DSH_SANDBOX=/absolute/path/to/pangdun-dsh-box
mkdir -p "$PANGDUN_DSH_SANDBOX/install"
npm --prefix "$PANGDUN_DSH_SANDBOX/install" install --save-exact --ignore-scripts @deepseek-ai/dsh@0.2.2-rc.5
export PANGDUN_DSH_PACKAGE="$PANGDUN_DSH_SANDBOX/install/node_modules/@deepseek-ai/dsh"
export PANGDUN_DSH_VERSION=0.2.2-rc.5
export PANGDUN_DSH_ENABLE=1
export PANGDUN_DSH_ISOLATION=linux-bwrap
```

明确配置要走 DSH 的岗位，例如 `{"id":"dsh-notes","name":"DSH 摘要员","role":"将已授权的输入整理成文本摘要","backend":"dsh","keyEnv":"DSH_NOTES_KEY"}`。由管理员在启动环境提供该密钥。代码只把它映射到子进程需要的 `DEEPSEEK_API_KEY`，不继承主应用登录令牌、用户目录或其他岗位的模型密钥。DSH 模型由其独立组合配置决定，岗位上的模型显示名不会武断地改写 DSH 内部模型。

开发机的合成环境可复跑：

```sh
PANGDUN_TEST_DSH_ROOT="$PANGDUN_DSH_SANDBOX" node --test test/dsh.test.mjs
```

未设置 `PANGDUN_TEST_DSH_ROOT` 时，真运行时＋假模型那一项明确跳过，其余夹具仍运行。测试临时启动本机假模型服务。运行器只接受 `http://127.0.0.1:明确端口` 形式的 `PANGDUN_DSH_LOOPBACK_BASE_URL`；实际连官方模型时不设此变量。尚未对真实 API 发请求。

## 执行边界

- 按官方 CLI 约定固定执行 `dsh --profile headless --permission-mode read-only --approval-policy never -`；任务和有限的会话历史走 stdin，不拼 shell 命令。
- 隔离执行挂载独立安装树为只读，只挂载该岗位的独立数据目录为可写，另外提供系统运行必需的只读文件、临时目录、独立进程命名空间。固定补丁关闭 rc.5 的模型文件、终端、网页、插件管理、子代理和工作流工具；若版本不符则不运行。启动凭据只发给选用的 DSH 后端。
- **网络不是 bubblewrap 隔离边界**：为让 DSH 访问配置的模型，进程保留出站网络。应只用受信安装与用户自己控制的部署网络，勿挂载陌生插件。开发试验只使用环回假模型；若需要强制出站白名单由部署环境另行落实。不要把网络共享解释为允许访问私有资料。
- 主应用把停止与失败保存在自己的任务账。取消只结束本地 DSH 进程，不能承诺撤回已经发给模型的请求或费用；超时和未确认不自动重发。新版会话按胖蹲现有历史生成新的一轮，不绑定或覆盖 DS Bot 原会话。未实现 DSH 内部工具执行、在线审批或已发生外部操作的断点恢复。

官方依据：[headless 文档](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/bundle/headless)、[CLI 帮助](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cli-help.md)、[sandbox 边界](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/sandbox.md)。固定版本的参数和补丁行以实际 npm 包复核，不用滚动 master 代替运行验收。
