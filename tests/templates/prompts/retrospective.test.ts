import { describe, it, expect } from 'vitest';
import { buildRetroPrompt } from '../../../src/templates/prompts/retrospective.js';

describe('buildRetroPrompt', () => {
  const sampleYaml = `schema_version: 1
title: "分析日志"
background: "用户想了解最近的错误模式"
goal: "分析过去一周的错误日志"
expectations: |
  输出保存到 clawspace/log-analysis/
subtasks:
  - id: collect-logs
    description: "收集日志"`;

  it('should include contractYaml in output', () => {
    const result = buildRetroPrompt('my-claw', 'c-001', sampleYaml);
    expect(result).toContain(sampleYaml);
  });

  it('should include clawId and contractId', () => {
    const result = buildRetroPrompt('my-claw', 'c-001', sampleYaml);
    expect(result).toContain('my-claw');
    expect(result).toContain('c-001');
  });

  it('should include skillsSummary when provided', () => {
    const result = buildRetroPrompt('my-claw', 'c-001', sampleYaml, '## Skills\n- gen-report');
    expect(result).toContain('gen-report');
  });

  // Phase 2340 Step E：begin 无依据参数，submit 携带依据；冲突后重新 begin。
  it('Step 4 instructs begin/submit/new-begin workflow, not direct dispatch writes', () => {
    const result = buildRetroPrompt('my-claw', 'c-001', sampleYaml, '## Skills\n- gen-report');
    expect(result).toContain('chestnut dispatch-skill edit begin <skill-name>');
    expect(result).not.toContain('chestnut dispatch-skill edit begin <skill-name> --reason');
    expect(result).toContain('chestnut dispatch-skill edit submit <edit-id> --reason');
    expect(result).not.toContain('chestnut dispatch-skill edit retry');
    expect(result).toContain('chestnut dispatch-skill history <skill-name>');
    expect(result).toContain('kind=conflict');
    expect(result).toContain('不得伪报技能已更新');
    expect(result).toContain('chestnut skill install <目录>');
    // 来源解析失败在 submit 时拒绝，并通过同命令显式补身份重提。
    expect(result).toContain('退出码 5');
    expect(result).toContain('--actor "subagent:<你的任务短 id>"');
    expect(result).not.toContain('chestnut dispatch-skill edit basis');
    // Phase 1929 Step B：旧 skill 命令族字面零命中（反向——只宣传 dispatch-skill 入口）
    expect(result).not.toContain('chestnut skill edit');
    expect(result).not.toContain('chestnut skill history');
    // 旧共享写指令零命中（反向）
    expect(result).not.toContain('用 write 工具写入 dispatch-skill');
    expect(result).not.toContain('dispatch-skills/<skill-name>/');
    expect(result).toContain('已发布版本的导出视图');
    expect(result).toContain('下次同名 dispatch 调用替换');
    expect(result).toContain('scripts/');
  });

  it('Step 5 requires published version reference or explicit unpublished note', () => {
    const result = buildRetroPrompt('my-claw', 'c-001', sampleYaml);
    expect(result).toContain('published version');
    expect(result).toContain('未发布');
  });
});
