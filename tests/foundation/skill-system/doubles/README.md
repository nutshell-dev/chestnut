# VersionStore 受控替身

`version-store-world.ts` 是 SkillSystem 对其依赖 VersionStore 的**受控假设**，只覆盖域协议实际调用的入口与只读/整根发布方法。它不是 VersionStore 自己的规则验证实现，也不支持旧协议的前缀 `publish`。

信任来源是 `tests/integration/skill-system-version-store-contract.test.ts`：同一组场景对真实 VersionStore 与本替身各运行一次，并共用一份手写期望。该契约测试属于 `integration-io`，**日常 `test:fast` 不会运行它**；模块测试全绿并不能单独证明替身没有漂移，收尾必须运行契约测试。

维护纪律：

1. 禁止加入绕过公开契约的“方便测试”行为，例如绕过 `expected` 或候选父校验。
2. SkillSystem 新增 VersionStore 调用时，先补真实/替身契约场景，再扩展替身。
3. 故障必须命中；模块测试结束调用 `assertNoPendingFaults()`，防止未触发故障造成假绿。
4. 替身只支持文本普通文件；符号链接、可执行位、特殊条目与导出保真由 VersionStore 套件或集成测试承担。
5. 旧协议及前缀 `publish` 不在替身中实现；需要旧协议服务的用例归集成层。
