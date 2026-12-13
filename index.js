import * as skills from './vendor/skills/lib/index.js';
import * as mcp from './vendor/mcp/lib/index.js';
import * as recursive from './recursive-skills.js';

export const name = 'dk-dsh-skills-mcp-manager';

export function apply(ctx, config = {}) {
  // Keep each provider's own injection and disposal scope.
  ctx.plugin(recursive, config.skills?.filesystem ?? {});
  ctx.plugin(skills, config.skills ?? {});
  ctx.plugin(mcp, config.mcp ?? {});
  // The settings UI also runs in hosts without an agent prompt service.
  ctx.inject?.(['systemPrompt'], ({ systemPrompt }) => {
    systemPrompt.section({
      name: `${name}:skill-installation`,
      order: 8100,
      interpolate: false,
      text: `仅在用户要求安装 DSH 用户技能时：集合成员放在 skills/<组名>/<技能>/，即使只选一个也沿用原组或集合名，不按作者分组，不平铺。无归属的独立技能放 skills/<技能>/。更新保留原路径。
本地导入用 node "$DSH_PROFILE_DIR/node_modules/${name}/install-skill.js" --dry-run [--group 组名] <本地路径> 预览；核对目标和冲突后去掉 --dry-run 执行，检查 imported/skipped。无法推断时显式指定已知组；不明确就询问。勿绕过权限或直接复制到技能目录。`,
    });
  });
}
