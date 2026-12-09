# dk-dsh-skills-mcp-manager

一个安装包、一个 **Skills & MCP** 设置入口，分页复用 Skills Manager 1.4.1 和 MCP Manager 0.1.6 的设置页面及其后端，不提供这两个管理器的聊天管理工具。固定版本实现随包分发，并内置原 `dk-recursive-skills` 的递归发现能力，不再需要独立发现插件。

## 独立项目与版本

本仓库从 `dk-dsh-back` 提取完整插件，源码、客户端构建、测试和安装入口均位于项目根目录，不再依赖 workspace。保留原 Git 历史；独立项目从 **0.0.1** 起计数（当前 **0.0.6**），功能与 DSH 兼容范围没有回退。Skills 管理、递归发现和 MCP 管理继续作为一个完整安装包发布。

仓库：<https://github.com/Dikui/dk-dsh-skills-mcp-manager>。

此版本号低于原组合包的 `0.2.x`，不是按版本比较自动升级；需要切换时，请显式选择新归档。旧仓库、现有安装配置和用户数据不会由此迁移自动改变。

## 安装与切换

1. 在 DSH 插件管理中停用旧的 `dk-recursive-skills`、`@michengai/dsh-skills-manager` 和 `@oh-agent/dsh-mcp-manager`（保留其数据和技能文件）。不要同时启用，避免重复扫描、注册 API 和技能提供器。
2. 上传本项目生成的 `dk-dsh-skills-mcp-manager-0.0.2.tgz` 并升级/启用同名插件。仅保留这一个插件启用。
3. 如果插件管理提示需重启，先完整退出并重新启动 DSH，再刷新 GUI 并在设置中打开 **Skills & MCP**；不要仅靠页面刷新保证宿主代码已替换。原 Skills 侧栏入口及入口位置选项统一收敛为此设置入口。
4. 回滚：停用新版本，恢复旧 Manager 安装包并重新启用独立 `dk-recursive-skills`；旧版各插件用户也可恢复原来的插件组合。

本插件不再注册 `mcp_manage` 和 `create_skill` 聊天管理工具。请在 **Skills & MCP** 设置页管理 MCP、创建或安装技能；已接入的 MCP 服务提供的工具和已启用技能仍可在聊天中调用。数据目录、HTTP API 路径及写入保护沿用原插件；无需搬迁技能、MCP 配置、分类或备份。现有 Manager 参数分别放入 `config.skills` 和 `config.mcp`；旧 `dk-recursive-skills` 的文件系统参数迁到 `config.skills.filesystem`，默认无需配置。此迁移不会自动修改当前运行中的配置。

```yaml
config:
  skills:
    gitTimeoutMs: 120000
    filesystem:
      watch: true
  mcp:
    includeProjectScope: true
    probeTimeoutMs: 20000
    backupsToKeep: 20
```

## 嵌套技能发现

在原仓库的 0.2.0 版本中，递归发现已合并为本插件的内置模块，独立项目 0.0.1 继续保留：DSH 运行时 provider 与管理页共用 `readonly-discovery.js`，不再维护两套目录遍历逻辑。运行时复用官方 YAML 解析、正文加载、文件访问检查和目录 watcher；管理页仍保留禁用、无效及被覆盖技能的完整列表，不能用运行时的可调用列表替代。

- 支持每层分类目录中的单文件 `.md` 和包含 `SKILL.md` 的技能包；遇到技能包即停止进入其资源目录。隐藏分类目录和 `node_modules` 不扫描；目录链接可只读发现，按祖先 realpath 防止循环。
- 共用上限为 6 层、2000 个目录、20000 个目录项。达到上限时管理页显示警告，运行时返回不完整观察；不会把截断结果当成完整目录缓存。
- 嵌套技能支持搜索、详情、启停、分类和备注；管理键使用相对路径，调用仍使用 frontmatter 的 `name`。更深的嵌套文件、根目录技能包及不符合直接写入规则的名字只读，不提供移入回收站。分类目录不会被同名技能覆盖或删除。
- 默认用户及项目目录无需搬迁。其他 Agent 来源仍由 Manager 的来源设置管理；原递归插件自定义文件系统根参数可迁入 `skills.filesystem`。

### 批次目录

DSH 用户技能根支持一层批次目录：`~/.dsh/skills/<批次>/<技能>/`。

- 批次作为可折叠分组显示在 DSH 技能来源列表中；组头显示批次名称、成员计数、整批开关和“安装到此批次”入口。批次开关关闭后，其中所有技能立即失效，之后新加入的技能也继承关闭状态。逐技能的启用记录不会覆盖批次开关。
- 批次中的技能可以单技能启停、移入回收站、移动到其他批次或根目录；移动技能时会同步迁移禁用/启用记录、分类、分类内顺序和备注。
- 点击 DSH 来源标题栏或批次组头的“安装批次”入口打开安装对话框；来源中每个含 `SKILL.md` 的子目录（或 `.md` 文件）会整体安装到指定批次；已存在的同名技能按跳过/覆盖处理。批次目录不存在时会创建。
- 批次即来源：同一批次只允许一个来源。仓库安装时批次名必须等于来源 owner（例如 `janestreet`）；从仓库安装对话框会默认填入 owner，已有技能记录用于校验，跨来源写入会报 `error.batch.source`。
- 根目录直放仍然合法：清空批次即可安装到 `~/.dsh/skills/`，但该技能不属于任何批次，也就没有分组、整批开关和“安装到此批次”入口。
- 只有 `~/.dsh/skills` 支持批次；其他用户来源和项目技能目录中的嵌套条目仍按只读处理。更深层的三级路径不视为批次技能。

内置 provider 名称为 `dsh-skills-manager-recursive`。保留官方来源优先级并加 0.5，让已有官方同来源条目优先；Manager 的启停策略 provider 继续负责覆盖调用权限。每个已扫描目录复用一个官方 watcher；大目录有额外监听成本，不要把根设置成整个主目录或代码仓库。

## 打包与开发验证

干净检出后可直接执行 `npm pack`，无需先安装依赖。打包只构建客户端，不运行测试。

在 CI 或发布前单独安装依赖、构建并运行测试：

```sh
npm ci
npm run build
npm test
```

目标宿主：DSH 0.2.2-rc.3，peer 版本精确锁定。递归模块依赖官方导出的 `FileSystemSkillProvider.roots` 和 `watchManager` 实现钩子；升级宿主必须重新验证。`vendor/` 基于安装版本并保留许可证；Skills 后端包含本项目的嵌套发现与分类目录保护修复；`build.js` 适配客户端入口、移除上游反馈按钮并使用宿主主按钮配色，`client-main.js` 提供统一导航。构建只生成客户端，不会从上游同步后端。手动更新 `vendor/` 时，须保留两个管理后端不注册聊天工具的本地改动，运行 `node --test test/mcp-route.test.js test/skills-route.test.js` 检查注册边界和设置 API，再验证构建锚点及 GUI。

自动检查覆盖后端组合/配置、客户端单入口注册、分页切换、上下文透传和卸载清理；不替代真实宿主中的端到端操作验收。此包未自动替换当前运行中的插件。

`npm install --package-lock-only` 仍报告既有 DSH peer 依赖链的高危告警；本次只沿用宿主依赖，不执行可能破坏兼容性的 `npm audit fix --force`。
