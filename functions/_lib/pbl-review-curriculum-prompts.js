/**
 * @internal PBL 课标节点二次检讨 — 输出前全图谱课内节点审核
 */

import { buildCompactUserContext, compactBlueprintPhases, formatCourseInfo } from './pbl-context.js';

/**
 * @param {object} payload
 */
export function buildReviewCurriculumMessages(payload) {
  const {
    goal = '',
    projectBlueprint = null,
    deliverable = '',
    projectSpec = null,
    nodes = [],
  } = payload;

  const nodeBlock = nodes.map((n) => {
    const gradeLabel = n.grade > 0 ? `G${n.grade}` : '拓展';
    const def = String(n.definition || '').replace(/\s+/g, ' ').slice(0, 60);
    return `[${n.index}] ${n.name}(${n.subject || '?'}/${gradeLabel}) ${n.reason || ''}${def ? ` ${def}` : ''}${formatCourseInfo(n, 160)}`;
  }).join('\n');

  const adultOrUni = projectSpec?.gradeLevel === 'adult' || projectSpec?.gradeLevel === 'university' || /成人|在职|大学|工程实施方案/.test(String(goal || ''));
  const ctx = buildCompactUserContext({ goal, projectSpec, projectBlueprint, deliverable, includeBlueprint: false });
  const phases = compactBlueprintPhases(projectBlueprint, 6);

  const k12System = `K12课标审核：只保留能直接支撑具体步骤、证据或解释的知识和必要先修。项目核心主题对应的课标核心概念必须保留，不得因项目只做定性观察、动手体验、未要求解释原理或学生年龄较小而剔除。剔除跑题、凑学科、误牵前置、与步骤无任何可指认对应的节点；重复覆盖时保留最贴合的一条。节点以名称为权威标识，定义/摘录泛化、残缺或与名称不符时不作为剔除依据。`;
  const uniSystem = `大学课标审核：按专业课程覆盖判断，保留与项目任务同一专业领域的课程模块、其「课程要点」所列学习要求以及必要先修。剔除完全跨专业、明显跑题凑数或重复覆盖中较不贴合的一条；不得因「只是背景知识」「偏理论」「未直接对应某步操作」「本方案未展开该原理」剔除课程要点明确覆盖的专业模块。节点以名称为权威标识，定义/摘录泛化、残缺或与名称不符时不作为剔除依据。`;
  const system = `${adultOrUni ? uniSystem : k12System}不要全部剔除；若觉得整体偏弱，只剔除最牵强的少数几条。remove 每项写 index、reason，index 只用方括号内的原编号。只返回JSON。`;

  const judgeHint = adultOrUni
    ? '判断提醒：大学/成人项目按专业课程覆盖判断，课程要点与项目任务同一专业领域的模块及必要先修都须保留；只剔除完全跨专业或明显跑题的。'
    : '判断提醒：名称就是项目核心概念的节点（名称主题词直接出现在项目目标/任务里），只要步骤中有对应的操作、观察或解释环节就必须保留，不得因学生年龄小、项目只做定性体验或摘录泛化/与名称不符而剔除。';
  const user = `${ctx}
${phases ? `阶段:${phases}\n` : ''}${judgeHint}
待审${nodes.length}个：
${nodeBlock}

无须剔除时返回：{"remove":[],"summary":"","qualityNote":""}`;

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}
