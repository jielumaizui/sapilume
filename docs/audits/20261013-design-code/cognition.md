# P3–P6 Cognition / Context / Action / Evolution 对齐审查

输入：产品 dd0827e6bf9e5b03a1f54c06fd39807a2a872300；蓝图 a8b57c788614ee92c318d35a62e89e90686c1b67。只读；没有改产品代码、真实 profile、模型或外部平台。下列为已确认差异；代码审查覆盖不代替全量运行验收。

## COG-01 — P6 生成 TASK_METHOD 被收窄为顺序纯计算，缺失三种节点及条件图（高）

**设计依据**：P6详细设计 §5.2，205–217行：最多12节点的DAG，read_evidence/select_context/infer/compute/invoke_capability/request_observation/emit_result七种；条件边只读取前序schema字段。§6.1–6.3要求所有TASK/TRAIN/EVALUATE共用执行器、逐effect权限/预算/send-intent/未知不重发/续证cut/取消。§7.3第324行要求随机模型三重复、确定性程序不凑重复。计划§6/§11及设计§20.4未授权降为四节点；计划425行显式包括候选每run有模型effect的预算情景。

**实际代码**：
- `apps/core/src/modules/evolution/capability-revision.ts:223-307` WorkflowNodeSchema只有四类，GeneratedCapabilitySpecSchema强制每个next=index+2，无branch。
- `apps/core/src/modules/evolution/capability-build-model.ts:43-47,74-99` builder明确要求顺序read/compute-or-invoke/emit，wire同样只有四类；合法设计方法不能生成或准入。
- `apps/core/src/modules/action/action.ts:151-300` Context、推理、观察全是BUILTIN_BASELINE固定编号分支；`:346-389` infer只接受LEARNING_METHOD+TRAIN，语义是构建候选，不能冒充TASK推理；`:474-545` nested采用线性遍历。
- `apps/core/src/adapters/sqlite/action-claim-store.ts:18-31` MODEL lane只收baseline3/5、temporary0、learner infer；普通生成任务没有模型节点调度。
- `apps/core/src/modules/evolution/capability-evaluation.ts:167-203`冻结纯compute假设、C/ABLATION repeats=1；新模型节点如果只放开schema会导致随机候选评价不足。

**确定性诊断**：对当前dist GeneratedCapabilitySpecSchema执行无IO纯schema检查，合法四节点基准接受，infer/select_context/request_observation及compute.branch均拒绝。命令结果：`{"baseline":true,"missingNodeResults":[{"kind":"infer","accepted":false},{"kind":"select_context","accepted":false},{"kind":"request_observation","accepted":false}],"conditionalAccepted":false}`。仅用于代码缺口诊断，不是锁定工具链测试回执（shell默认Node26.5）。源码与上述拒绝分支一致。

**最小贯通修复清单**（同一canonical owner，不允许schema表面支持）：
1. 在现役生成图schema/wire/prompt定义三节点typed输入/输出/用途及条件边；统一前向DAG与支配关系验证，保证每条路径引用已执行节点；任务禁止learner-only两节点。
2. Action把baseline已有Context/模型/观察窄port接为真实生成节点：Context使用同一selector；TASK推理使用独立Action typed请求，不复用learner CAPABILITY_BUILD；观察经CG/SE创建exact request并等待continuation。
3. 现役claim/step/model-attempt持久化按实际node kind和id调度，移除仅3/5模型编号假设。每个effect前重查授权/代际、预算预留及socket前send-intent，已发未知不得重发。
4. 续证继续原execution且冻结新cut，不改已执行节点/原cut；取消、delete、restore晚到返回阻断；实际emit node id替代learned结果固定6。
5. TRAIN/EVALUATE保持保护实验输入、隔离Context和观察，不发布生产Source/ProblemThread；模型费用原owner单份事实；嵌套继承purpose/root预算/取消/隔离，条件边与恢复遵守同一执行语义。
6. 在候选生成前冻结可支持随机图的评价重复和调用上限；不能见结果后改阈值。调整同一evaluator预算估计和ablation语义，确保含模型候选C三重复、确认10例与关键失败门不变，纯compute仍可一次。
7. 生产路径删除原四节点限制与固定编号假设，更新prompt/selector/runtime资格版本使旧证明不自动覆盖新实现；新增真实生产executor节点/分支/嵌套/重启/权限/未知/续证反例，再跑Action/EV/Context/生命周期、P6 adverse、完整关联门。

## COG-02 — 无法纠正已接受的 ProblemEpisode→ProblemThread 关联（中）

**设计依据**：P6详细设计§4.1第156行：用户纠正关联后生成新revision，不改写历史执行。

**实际代码**：
- `apps/core/src/application/capability-commands.ts`仅createProblem(54)、readProblem(158)、listProblems(169)、acceptTask(173)、continueTask(303)、reportOutcome(385)、readStatus(487)、cancelTask(537)。没有纠正关联命令。
- `apps/core/src/adapters/loopback-http/capability-routes.ts:20-153`只有创建/读取problem、执行/续证/取消/结果反馈，无关联纠正接口。
- `apps/core/src/adapters/sqlite/cognition-problem-store.ts:480-581`只有acceptHistoricalEpisode、acceptEpisode、commitEpisodeResult；episode问题身份首次接受后无用户修订入口。全仓相关problem/capability生产路径未找到correct/reassign/relink/association实现。

**影响**：用户把原生turn显式关联错误问题后，只能保留错误归属或新建问题/执行；不能按设计保存纠正关联，也无法让后续独立组/gap诊断反映用户纠正。

**根修复**：CG内保存用户明确关联修订及exact USER证据/幂等/CAS；不改AC执行历史绑定。应用命令和真实Workshop操作贯通；所有当前episode读模型、independence/gap引用采用现役CG有效关联，旧origin/执行身份保留。删除证据、权限、恢复、重放及已有gap输入资格随原owner失效，不建第二episode成功计数。至少覆盖错误目标纠正、跨用户/已删目标拒绝、CAS/重放、历史执行不改写、独立组不扩数。

## 已检查的其余边界（未发现新的确定差异）

| 设计分母 | 实现追踪 | 现有验证入口/证据边界 |
| --- | --- | --- |
| P3 §16 A01–A21：Run/Context/反馈/停止、历史资格 | agent-runtime.ts、agent-run-controls.ts、agent-run-feedback.ts、Context request identity/final recheck；UNSUPPORTED stop与end协调分离 | 原Run/Context/feedback测试及六native门需按实际平台运行；此次没有代签平台 |
| P4 §18 V01–V30：唯一policy、多target、依赖/rollback | evolution-policy-rollback.ts对previous的evaluation/restore/model/QA/授权依赖复核；behavior-policy/slot及evaluation owner | 原evolution comparison/cognition retry/context gates；P6 query摘要是明确新缓存绑定要求，不误报为旧P4禁止hash的回退 |
| P5 §21.2 V01–V51：标准、exact USER反馈、provenance、summary | judgment-standard-maturity.ts、judgment-signals.ts、judgment-evidence-summary.ts、decision-support-selection和CG外部证据owner | 信号归因、独立episode计数、summary canonical重算有现役实现；未据文件存在宣称全部运行PASS |
| P6 §4：缺口发现 | capability-gap-discovery.ts 先权限/输入/故障、来源/session connected components、三独立两同类、新证据重开 | capability-gap-discovery/learning测试；高影响一次提前仅设计‘可’，未当必须入口误报 |
| P6 §7/8：冻结协议、隐藏材料、L3 | capability-evaluation.ts、learning-method-evaluation/execution/protocol.ts，protected permits、无evaluator port给producer | 实证不足与机制错误分开；当前L3 EVIDENCE_UNAVAILABLE是已明确证据边界，未强行放宽预算 |
| P6 §9–13：检索/提问/自动预算 | retrieval-shortcut.ts做eligibility/conflict/term覆盖；review-question-selection.ts未知/负担/不同动作；autonomy-policy及daily compute owner | 原autonomy-budget/TaskQuery/review/adverse入口；未操作远程模型或真实用户 |
| P6 §15：problem/outcome删除传播 | cognition-problem-store.ts sourceExactRefAvailable/25条量子/UNKNOWN/closed、current checks | 原生命周期/portable/删除测试，未运行全量此处不记新PASS |

## 非新增缺陷及有限证据

- TASK capability同时12个的容量、真实L2/L3增益、实际用户持续价值、当前Windows/远程CI都不能由本审查推定。
- ProblemThread `PAUSED`仅schema/消费谓词、没有生产写入口；设计页面表未明确要求独立problem暂停操作，因此暂不另立已确认bug，不借此添加泛化状态管理UI。
- 本报告完成的是委派范围内设计矩阵与关键owner的只读交叉审查，不宣称逐行证明所有P3–P6源文件无错误；正式完成依赖修复后的冻结全分母运行结果。
