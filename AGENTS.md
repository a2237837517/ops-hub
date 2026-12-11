# ops-hub

通过 MCP / HTTP / CLI 操作客户端前，先读 `docs/pitfalls.md`（踩坑与规避，仅针对本项目）。

- **每用 mcphub/ops-hub 处理完一件事就沉淀一条，要精简有效**：写清哪个客户端、哪个服务、哪个接口，
  症状 → 原因 → 修法 → 验证，四段之内 → 见 `docs/pitfalls.md` 「写文档」。
- **批量/原子操作**：多条独立命令用 `ops_exec_batch`，临时脚本用 `ops_run_script`，
  等服务就绪用 `ops_wait`，别逐条 exec 再 `Start-Sleep` → 见 `docs/pitfalls.md` §7.1。
- **`0xC0000142` 不是升级失败**：agent 在线但任何命令都 exit 3221225794 是服务会话资源耗尽，
  需现场重启机器 → 见 §8.1。
- **单台断线先看 agent.log，别归因杀软**：多台同时断＝hub 侧重启 → 见 §8.2。
