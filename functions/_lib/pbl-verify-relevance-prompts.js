/**
 * @internal PBL matched 节点相关性二审 — 剔除 match/召回幻觉
 */

import { buildCompactUserContext, compactBlueprintPhases, formatCourseInfo } from './pbl-context.js';

/**
 * @param {object} payload
 */
export function buildVerifyRelevanceMessages(payload) {
  const {
    goal = '',
    deliverable = '',
    projectBlueprint = null,
    matched = [],
  } = payload;

  const phases = compactBlueprintPhases(projectBlueprint, 6);
  const nodeBlock = matched.map((n) => {
    const gradeLabel = n.grade > 0 ? `G${n.grade}` : '拓展';
    return `[${n.index}] ${n.name}(${n.subject || '?'}/${gradeLabel}) ${n.reason || ''} | ${String(n.definition || '').slice(0, 100)}${formatCourseInfo(n)}`;
  }).join('\n');

  const ctx = buildCompactUserContext({ goal, projectBlueprint, deliverable, includeBlueprint: false });
  const adultOrUni = /成人|在职|大学|本科|研究生|工程实施方案|产业级/.test(String(goal || ''));
  const k12System = `课标相关性审核：结合课标定义、课程要点与项目步骤，判断学生在哪一步用它完成什么操作、证据或解释。
应保留：①项目核心主题对应的课标核心概念（如制作乐器对应“声音的产生与传播”），项目即使只做动手体验、定性观察或口头解释，也算直接支撑，不得以“学生年龄小”“未要求解释原理”“仅操作层面”为由剔除；②完成步骤实际用到的工具、测量、记录、表达类节点；③缺了会卡住步骤的必要先修。
应剔除：①仅词语重合、背景相近，在步骤中找不到具体使用环节的；②拿与本项目无关的基础原理硬套操作；③同一能力重复覆盖时只留最贴合的一条；④明显跑题凑学科。
节点名称是节点的权威标识；若后附定义/课标摘录明显泛化、残缺或与名称不符，以名称为准判断主题，不因摘录没提到项目对象而剔除。`;
  // 大学/成人项目用「专业课程模块覆盖」口径：课程要点明确覆盖的同领域模块与必要先修即属直接支撑，
  // 不能套用 K12 的「必须对应某一步具体操作」，否则会把专业基础课整体清空。
  const uniSystem = `大学/成人课标相关性审核：结合节点名称、中文描述与「课程要点」，判断该知识点是否属于完成本项目必须修读的专业课程模块或必要先修。
应保留：①课程要点与项目任务处于同一专业领域、构成该设计/实施方案知识基础的模块；②项目计算、验算、选型、绘图、规范引用所依赖的原理、方法与先修课程；③完成产出实际用到的测量、计算、记录、规范与表达类节点。
应剔除：①完全跨专业、与项目领域无关的；②拿与本项目无关的基础原理硬套操作；③同一能力重复覆盖时只留最贴合的一条；④明显跑题凑数。
节点后附「课程要点」列出的是修读本项目所需的学习要求，属于直接支撑；不得因「只是背景知识」「偏理论」「未直接对应某步操作」「本方案未展开该原理」剔除课程要点明确覆盖的同领域模块。节点名称是权威标识，定义/摘录泛化或残缺时以名称为准。`;

  const system = `${adultOrUni ? uniSystem : k12System}
拿不准时保留。不凑学科和数量。remove 每项写 index、reason，index 必须照抄方括号内的原编号。只返回JSON。`;

  const judgeHint = adultOrUni
    ? '判断提醒：大学/成人项目按专业课程覆盖判断，课程要点与项目任务同一专业领域的模块及其必要先修都应保留，不以「背景知识」「偏理论」「未直接对应某步操作」为由剔除；只剔除完全跨专业或明显跑题的。'
    : '判断提醒：名称就是项目核心概念的节点（名称主题词直接出现在项目目标/任务里，如“声音”项目里的“声音的产生与传播”），只要步骤中有对应的操作、观察或解释环节就必须保留；摘录泛化、残缺或与名称不符时以名称为准，不以“定义里没写到项目对象”或“学生不解释原理”为由剔除。';
  const user = `${ctx}
${phases ? `阶段:${phases}\n` : ''}${judgeHint}
待审${matched.length}个：
${nodeBlock}

无须剔除时返回：{"remove":[],"summary":""}`;

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}
