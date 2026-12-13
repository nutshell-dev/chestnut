/**
 * SkillSystem 路径常量集中定义
 * 
 * 集中 'skills' / 'clawspace/dispatch-skills' 字面量 / caller 风格统一并轨第 5 次复用模板
 * 同 phase345 audit event / phase347 tool name / phase349 watchdog audit / phase355 audit factory + skill events
 * 
 * phase370 已立 + phase399 补 SUBDIR 派生 / B.p169-2 完整闭环
 * 
 * 应然（design/modules/l2_skill_system.md）：
 * - skillsDir 必填 / 不预设默认值（B.p169-3 闭环）
 * - 字符串字面量集中 const（B.p169-2 闭环）
 */


/** per-agent 自身 skills 目录默认值（motion 自有 + 各 claw 各自 skills） */
export const SKILLS_DIR_DEFAULT = 'skills' as const;

/**
 * skill 目录发布态 marker。安装方在缺席目标独占占位后立即写入，全部来源文件
 * 落位并检查后删除；registry 只消费此 marker 的在与不在：在 = 不可消费的中断
 * 目录，不在 = 完整交付或普通用户内容。marker 只描述当前目标，不推出其他目标状态。
 *
 * 来源快照前后均检查 marker：来源正在发布时 fail-closed/retry，marker 不进入
 * snapshot/manifest/target payload；其他隐藏文件仍按用户内容复制。
 */
export const SKILL_PUBLISH_MARKER = '.skill-publishing' as const;

/**
 * 安装来源快照目录名前缀。可变来源先固定为本次安装独占的隐藏快照；成功后
 * 尽力清扫，失败保留诊断。registry 按点开头目录规则不注册快照。
 */
export const SKILL_SOURCE_SNAPSHOT_PREFIX = '.skill-srcsnap-' as const;

/** 源码树 bundled skills 资源目录名（非运行期 agent subdir） */
export const BUNDLED_SKILLS_DIR_NAME = 'skills' as const;

/** 技能库、编辑工作区、按次临时目录与池级摘要临时目录不进入自动快照（相对池目录）。 */
export const SKILL_POOL_SNAPSHOT_IGNORE: readonly string[] = ['*/repository/', '*/workspaces/', '*/tmp/', '.tmp-*/'];

// dispatch-skills const 物理迁 evolution-system/dispatch-skills-paths.ts (phase411 / 资源归属 EvolutionSystem)
