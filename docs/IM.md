# 在 DeepSeek Harness 中接收外部消息

CrewBot 使用 DSH Web 的 `dshIm` 服务接收文字来信，并将你确认的文字回执发回原会话。支持飞书或 Lark（`feishu`）、Slack（`slack`）、Discord（`discord`）、微信（`weixin`）和 QQ（`qq`）。Windows 独立版的跨机连接不包含平台登录。使用这些渠道时，请由 DSH Web 承载团队。一个平台账号只交给一个接收器。

## 安装和绑定

1. 按 [DSH 安装说明](DSH.md) 准备 0.4.0-rc.2 的 Web 配置和 CrewBot，按[网络说明](TOBS.md)设置 `CREWBOT_TOBS_HOME`。该目录要仅限本人访问。仅使用外部消息时，网络设置中的 `address` 保持 `127.0.0.1`，`publish` 留空数组。
2. 如果宿主已经提供兼容的 IM Provider，跳过重复安装。否则在空目录取得下方版本，先核对 SHA-256，再装入相同的 Web 配置。安装前停止正在运行的 DSH Web。

```sh
npm pack @botharness/im-provider@4.32.0-botharness.31 --ignore-scripts
sha256sum botharness-im-provider-4.32.0-botharness.31.tgz
```

Windows PowerShell 可用 `Get-FileHash .\botharness-im-provider-4.32.0-botharness.31.tgz`。核对结果应为 `761d43a2b564d438719afa313abeb66c92a3b47c8f2b332785e22a46653f2524`。

```sh
dsh plugin --profile web add ./botharness-im-provider-4.32.0-botharness.31.tgz
dsh web --dump-config
dsh web
```

3. 配置应包含 `xmanrui-dsh-im`。在 DSH「设置 → IM 机器人」里绑定仅供自己测试的账号，确认平台已授权接收和回复。账号密码、平台令牌和扫码信息都留在宿主。
4. 取得宿主账号编号、已认证的指纹、允许的发件人 ID 和会话 ID。停止 DSH，在私有网络目录的 `settings.json` 顶层添加 `im` 数组。保留其他已有字段。以下是示范值，使用时将它们替换为实际值。

```json
{
  "address": "127.0.0.1",
  "port": 8767,
  "publish": [],
  "im": [
    {
      "platform": "slack",
      "accountRef": "example_bot",
      "fingerprint": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "botId": "chief",
      "senders": ["U_EXAMPLE"],
      "conversations": ["C_EXAMPLE"]
    }
  ]
}
```

`accountRef` 是宿主的 IM 机器人编号，`botId` 是本机承办岗位编号。使用平台原始用户和会话编号。群内还需明确提及该账号。多条规则可以共用一个账号，但平台和指纹必须一致，且相同发件人在同一会话只能匹配一个岗位。规则冲突时该账号不会上线。

5. 用相同的环境启动 DSH Web，在「跨机协作」查看连接状态。给测试账号发一条无敏感信息的文字，核对来信、接单、审批、完成工单，再确认回复。回复限 4,000 字符，不能把文件附件发给外部聊天渠道。请在收件方核对。不要在真实工作群试发。

### 宿主未显示账号指纹时

指纹来自宿主 `dshIm.describeBot(accountRef)` 返回的 `account.fingerprint`。不要从消息正文采信指纹。熟悉 DSH 的管理员可在本人私有目录放入临时只读组件 `inspect-im.mjs`，配合下面的 `inspect-im.yml` 启动一次。它仅在本机输出账号编号和指纹，不输出凭据或消息。请勿共享终端记录。

```js
export const name = 'local-im-check'
export const inject = ['dshIm']
export function apply(ctx) {
  const timer = setTimeout(async () => {
    const service = ctx.get('dshIm')
    for (const {botId} of await service.listBots()) {
      try {
        const account = await service.describeBot(botId)
        if (account.connected) console.log(account.channel, botId, account.account.fingerprint)
      } catch { console.log(botId, '请核对该账号的登录状态') }
    }
  }, 10000)
  ctx.effect(() => () => clearTimeout(timer))
}
```

```yaml
- insert:
    - id: local-im-check
      name: ./inspect-im.mjs
```

在该目录运行 `dsh --profile web --patch ./inspect-im.yml --host 127.0.0.1`。核对完毕后停止临时实例，以普通的 `dsh web` 启动。仅在宿主账号已登录时才会显示已验证身份。

## 断线、换号和撤销

- 系统连接时检查账号、渠道、指纹和接收权限。在线期间每 15 秒检查一次，实际接收和回传前再次核对。连接失败会显示「失败」，按 1、2、4、8、16、32 秒递增，之后每 60 秒尝试重新连接。服务恢复后只接回原来授权的身份。检查身份最多等待 10 秒，注册接收器最多等待 30 秒。
- 账号指纹变化时拒绝旧授权，不会自动切到新账号。请先在宿主核对账号，再决定是否修改绑定。权限不够或有其他程序占用账号时，先排查并释放冲突。若宿主替换了接收器却始终报告在线，请重新加载服务。
- 来信依照原始消息编号、渠道、账号、指纹、发件人、会话及岗位去重。平台未重新投递的离线消息可能遗漏，断网后请与原会话对照。重连只恢复接收，不会再次发送旧回复。
- 回复等待最多 15 秒。出现「送达待核对」时，先在原会话确认收件情况，再由本人核对送达记录。超时、服务更换或回执缺失都可能发生在平台已收到消息之后。即使重启或更换请求编号，也不能绕过待核对状态重新发出。
- 解绑时先停 DSH Web，移除对应 `im` 规则，并在宿主解除平台授权。若整个 Web 配置不再使用该提供方，可运行 `dsh plugin --profile web remove @botharness/im-provider`。原收件箱与工单仍保留。网络目录中的 `tobs.sqlite` 含身份和往来记录，需单独保护。

## 复验范围

在仓库根目录运行 `npm ci --prefix integrations/tobs --ignore-scripts`。用上面已核对的 tgz 在独立空目录执行 `tar -xzf botharness-im-provider-4.32.0-botharness.31.tgz` 和 `npm install --ignore-scripts qrcode@1.5.4`。把环境变量 `CREWBOT_IM_PROVIDER` 指向解包后的 `package` 绝对路径，`CREWBOT_IM_TARBALL` 指向 tgz 绝对路径。安装检查另需 Node 26、pnpm 和 DSH 0.4.0-rc.2，可用 `DSH_CLI` 指向 CLI。

```sh
node --test integrations/tobs/im-install.test.mjs
node --test integrations/tobs/im-recovery.test.mjs
```

云端在临时 Web 配置中实装和移除上述发行包，实际加载 `dshIm`，观察未配置账号时自动重试。故障测试使用发行包的 `DeliveryService`、`createDeliveryAdapter`、`ExclusiveInboundConsumers` 和仓内的 Tobs 适配器。五个平台的传输由测试控制，用虚拟时钟推进退避，采用本机 SQLite 收件箱、工单和合成岗位。已检查初次失败、断线、恢复、换号拒绝、消息去重、回执丢失、重启后拒绝重复外发和卸载清理。未设置上述环境变量时，对应专项会明确跳过。

未登录真实外部账号。平台授权、真实消息路由、离线补发范围和平台回复时限仍需分别用本人测试账号核对。
