# 票↔守卫映射（公开面）

> PIT 台账本体在 `docs/internal/PIT-LEDGER.md`（本地面，不随仓）。此文件=票号↔守卫测试的公开映射，随仓。
> 守卫=全套 `node --test test` 中的具名测试；任何翻修必须让对应守卫保持绿。

| 票号 | 守卫测试 | 覆盖点 |
|---|---|---|
| PIT-1 | 全套 node --test（回归基线） | 旧套件挂起/EBUSY 清理序 |
| PIT-2 | test/relay.test.mjs | relay 初始化顺序 |
| PIT-3 | test/standing-scope.test.mjs「命令类逐次路径」+ 工具执行完成断言 | verifyOutput 返回形状 |
| PIT-4/5 | test/browser-read.test.mjs 真浏览器冒烟 | Edge CDP 握手与页面列表 |
| PIT-6 | test/sse.test.mjs 全组（含 15s 心跳/补缺） | 关服链完整性（ticketsDb.close） |
| PIT-7 | test/crew-work-ui.test.mjs「审批卡通用化」 | 全动作可批+卡面目标+查看命令 |
| PIT-8 | test/static-pages.test.mjs「审批卡/「始终允许」走岗位自动运行开关」 | auto_run 口径断言 |
| PIT-9 | test/provider.test.mjs PIT-9 | 长对话纪要保护 |
| PIT-10 | test/crew-collab.test.mjs PIT-10 | 群共享记忆注入 |
| PIT-11 | test/notify-push.test.mjs PIT-11 | 推送受岗位开关口径 |
| PIT-12 | test/artifact-download.test.mjs + test/crew-collab.test.mjs PIT-12 | 下载实现单轨 |
| PIT-13 | —（挂账，不动码） | 历史竞品名一处 |
