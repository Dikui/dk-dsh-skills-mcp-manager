# 项目推送规则

- 默认目标：`origin`，`https://github.com/Dikui/dk-dsh-skills-mcp-manager.git`，`main`。
- 提交信息沿用 Conventional Commits。
- 插件版本文件：根目录 `package.json` 的 `version`，以及 `package-lock.json` 顶层和根包版本；默认升修订号，用户明确指定版本或要求不升时除外。
- 统一管理插件的生成客户端和固定版本 vendor 是用户确认保留的交付文件；安装归档仍按 .gitignore 排除。
- 用户已确认保留上游 CRLF、示例路径和本次新增依赖锁；这些告警不代表真实本机数据。

## 限定豁免

仅豁免既有核实的代码表达式和假凭据示例，不豁免真实凭据。以下旧路径规则只用于保留的 Git 历史；同一内容移到根目录后使用对应的新路径规则。

```safe-push-allow
packages/dk-dsh-skills-mcp-manager/client.js token:t[.]detail[.]token
packages/dk-dsh-skills-mcp-manager/vendor/skills/lib/client.js token:t[.]detail[.]token
packages/dk-dsh-skills-mcp-manager/vendor/skills/lib/repository-updates.js token: plan[.]token
packages/dk-dsh-skills-mcp-manager/vendor/mcp/lib/ops.js ^  const secret = has[L]iteralSecret[(]server[)];
packages/dk-dsh-skills-mcp-manager/vendor/mcp/lib/canonical.js ^ [*]   --figma-api-key=fi[g]d_xxx[[:space:]]+[(]inline value[)]
vendor/skills/lib/client.js token:t[.]detail[.]token
vendor/skills/lib/repository-updates.js token: plan[.]token
vendor/mcp/lib/ops.js ^  const secret = has[L]iteralSecret[(]server[)];
vendor/mcp/lib/canonical.js ^ [*]   --figma-api-key=fi[g]d_xxx[[:space:]]+[(]inline value[)]
# 仅限更新预览的模拟响应、对应断言及测试中传递预览结果的两行。
test/client-batches.test.js ^      '/repositories/preview': [{] changes: [[][{] path: 'SKILL[.]md', kind: 'changed' [}][]], token[:] 'reviewed', localModified: false [}],$
test/client-batches.test.js ^    [{] path: '/repositories/update', body: [{] [.][.][.]copy, token[:] 'reviewed', overwrite: false [}] [}],$
test/repository-batches.test.js ^  await manager[.]update[(][{] [.][.][.]item, token[:] preview[.]token [}][)];$
test/repository-batches.test.js ^  await manager[.]rollback[(][{] [.][.][.]item, batch: 'custom', token[:] rollback[.]token [}][)];$
```
