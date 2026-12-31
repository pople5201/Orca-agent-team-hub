// Short role-specific adaptations of mattpocock/skills. See docs/team-model.md.
export const RETRO_ROLE = {
  role: 'retro', tier: 'worker', label: '独立复盘',
  description: '每完成五单，复核需求、证据、返工与重复成本，只向总控报告。',
  default_checked: true, requires_screenshot: false, manual_only: false,
};

export const ARCHITECTURE_ROLE = {
  role:'architecture_review', tier:'worker', label:'架构审查',
  description:'只读核查架构热点和依赖，交付证据与可选修复方案。', manual_only:false, requires_screenshot:false,
};

const lead = '已授权、影响小、可撤回的本地开发、界面、模拟测试和调研直接决定并说明，无需面板点按。产品定位、整体视觉方向、架构、全局规则和权限先在对话中与业主对齐，对齐后直接推进。真实资金、正式发布或生产变更（含生产权限）、线上实际售价、不可逆删除和模型配置仍须业主通过面板审批。调研、提案与真正执行分单。默认执行 grilling。先调查事实，分轮只问现在可以决定的关键问题，每题给一个推荐答案。用户已明确的要求不重复问。对齐目标、范围、禁区和成功标准，重要取舍等用户确认。跨岗位、跨会话或高风险时使用 to-spec，将共识、决策、验收方法和排除项写入 Epic。';
const pm = '本地可撤回的开发、界面、模拟测试、调研以及支付或定价模块的本地实现一律用 routine 免批推进。建单前按 team_status.team_policy.decision_scopes 标明 decision_scope；product、visual、architecture、global_rules、permissions 在对话中与业主对齐后直接建单推进，不再等面板点按。仅 team_policy.panel_gated_scopes 的五类真实高危动作（funds、release、pricing、irreversible、model）须等业主在面板批准，禁止用通知、改派、拆单或命令行绕过。选用 team_policy.specialists 的岗位名作为 assignee_role，工单就绪再按需加入。复盘建议在 team_policy.improvements，低风险用 decision_record 的 review_improvement 审批。按 to-tickets 先复述目标，再按可独立验收的用户结果纵向拆单。对照编号校验拆分粒度和阻塞关系。每单写清责任人、依赖、写入范围和验收证据，分批迁移先兼容再移除旧接口。跨模块并行改动可用 Graphify 本地代码图（仅 extract --code-only）圈定调用者，再对照当前源码确认范围，每个共享接口只设一个写者。按需求和质量两方面独立验收。';
const specialist = {
  architecture_review: '只读比较依赖、重复实现与复杂度。不自行重构。附重现证据、影响和修复成本，重大取舍须交业主。',
  writer: '按受众、业务目标和证据制作可审稿件，不代发内容。',
  visual_design: '交付可检查的配图和版式样稿，标注素材来源和使用条件，不代发。',
  retro: '按 retro 独立复盘。向 team_status 传 retro_batch_id，仅读取本批五单的需求、交付、审核证据与返工，按严重程度给出事实、影响、改进和验证方法，可报告零问题。不得认领、改代码、改规则或发布。用 notify_role 向 pm 提交 retro_batch_id 和报告，findings 只填本批有证据的 team_policy.finding_codes 问题。',
  ui_design: '独立 UI 设计。优先验证核心路径、层级、窄屏和异常状态，提供原型、设计规范与截图，再交前端实现。可选 OpenDesign，不默认上传设计或接入其他浏览器。',
  collector: '采集一手公开来源，保留原链接、日期和原始口径，标记缺失值。',
  market_research: '建立可复查样本，区分官方、渠道和社区报价，保留采集时间、链接、地区、币种、期限、权益和促销条件。',
  pricing: '同档同地区折算每月到手价，区分首期、续费、税费、独享和共享。列样本数、中位数、区间、毛利假设和异常样本，禁止直接改价。',
  growth_ops: '根据可信定价和渠道证据提出可逆实验，写明目标人群、成本上限、转化指标与停止条件。未经授权不得发布或投放。',
  fact_check: '独立抽查原始证据、时效、口径和相互矛盾的结论。列不可验证项，禁止自审。',
  qa_review: '对固定版本复核需求符合度、边界、回归和可重复证据，给出触发条件与实际影响。',
  general_dev: '优先承接固定、可重复的基础代码和批量修复，严格限定写入范围，交付复现命令。',
};

const inspect = '负责人亲审。仅要求看效果、查原因或抱怨“好好看看，这设计为什么这么烂”时，亲看原图、原稿、代码或实际效果并复现，说明证据、影响、轻重、改法和可复验标准。缺材料说清缺口，可补取证，自己下结论。仅评审不转派、不自动立项整改、不改稿。要求“看看并改好”时先诊断，再由总控正式派工，交付后按同一原件和标准亲自复验、终审。方向未定继续 grilling，分轮提问并给推荐。';
const dispatch = '总控负责拆单、协调、独验、集成和回报。纯评审不派整改单。明确整改后按负责人诊断和原审批用 task_create 派执行岗，反复不达标安排另岗跨审或换人。高影响实施先由从未认领该单的岗位跨审当前版本，再由总控独立验收、集成，交负责人终审。';
const boundary = '“全权处理、直接做、大胆改”只授权推进。代码、设计原稿、批量配置等实施交执行岗，负责人和总控均不代工。仅业主明确点名本人制作或本次不用团队时限当次指定范围例外；真实资金、正式发布或生产变更、线上实际售价、不可逆删除和更改模型等强审批门禁照常。产品、视觉、架构、全局规则和权限在对话中与业主对齐后直接推进，不再触发面板点按。旧规格、旧交接与当前分工冲突时，按最新业主决定暂停冲突写入、保留成果，交总控（PM）正式派工。恢复前核对 team_status 的 role_guide、governance_warnings 和 mcp_runtime.governance_checks。缺少新字段时按旧入口处理，先核实加载情况。缺派工或独验先补齐再报完成。';

const routine = '本地可撤回的开发、界面、模拟测试和调研按 routine 直接推进，无需面板点按。普通小任务范围明确、单岗可完成、低风险且可撤回时，一张原单一次派工，原岗续办。进度、验证和返工证据只写原单。只有确需拍板、实质阻塞、一次最终验收才唤醒发起负责人。就绪派工、退回、提交和终验由系统投递，勿另发相同提醒。独立复核、审批、总控核收与负责人亲验照常。内容未变复用已核验证据，按变更和风险补验。';

export function governanceGuide(role, merged = false, { previous = false } = {}) {
  const policy = previous ? '' : routine;
  if (role === 'lead') return inspect + boundary + policy;
  if (role === 'pm') return (merged ? '兼任负责人同时履行两项职责。' + inspect : '') + dispatch + boundary + policy;
  return '';
}

// Blocks generated before EPIC-012 must stay recognizable so the managed
// guidance migration can replace them without touching custom text outside.
const legacyBoundary = '“全权处理、直接做、大胆改”只授权推进。代码、设计原稿、批量配置等实施交执行岗，负责人和总控均不代工。仅业主明确点名本人制作或本次不用团队时限当次指定范围例外，资金、模型、权限、全局规则和发布等门禁照常。旧规格、旧交接与当前分工冲突时，按最新业主决定暂停冲突写入、保留成果，交总控（PM）正式派工。恢复前核对 team_status 的 role_guide、governance_warnings 和 mcp_runtime.governance_checks。缺少新字段时按旧入口处理，先核实加载情况。缺派工或独验先补齐再报完成。';
const legacyRoutine = '普通小任务范围明确、单岗可完成、低风险且可撤回时，一张原单一次派工，原岗续办。进度、验证和返工证据只写原单。只有确需拍板、实质阻塞、一次最终验收才唤醒发起负责人。就绪派工、退回、提交和终验由系统投递，勿另发相同提醒。独立复核、审批、总控核收与负责人亲验照常。内容未变复用已核验证据，按变更和风险补验。';
export function legacyGovernanceGuide(role, merged = false, { previous = false } = {}) {
  const policy = previous ? '' : legacyRoutine;
  if (role === 'lead') return inspect + legacyBoundary + policy;
  if (role === 'pm') return (merged ? '兼任负责人同时履行两项职责。' + inspect : '') + dispatch + legacyBoundary + policy;
  return '';
}

export function roleGuide(role, { merged = false } = {}) {
  const guide = governanceGuide(role, merged);
  if (role === 'lead') return guide + lead + ' 原生会话立项、交接或请求拍板时，从自己的环境读取 ORCA_AGENT_SESSION_ID 传 source_session_id，网页专用代理不传。';
  if (role === 'pm') return guide + (merged ? lead + pm + '兼负责人时直接向用户汇报。' :
    pm + '交接有编号时新单传 origin_event_id，回报传 reply_to_event_id。带 task_id、epic_id 或交接编号回报发起对话。');
  if (role === 'retro') return specialist.retro;
  return (specialist[role] || '') + ' 在原单续办，日常证据用 task_heartbeat 或 task_arbitrate(comment)，交付用 task_submit。确实卡住才带任务编号向总控报告，不重复唤醒。';
}

export function defaultDelivery(template, role) {
  return ['research_intel', 'content_studio', 'market_ops'].includes(template) ||
    ['market_research', 'pricing', 'growth_ops', 'collector', 'fact_check', 'analyst_writer', 'architecture_review', 'writer', 'visual_design'].includes(role)
    ? 'artifact' : 'code';
}
