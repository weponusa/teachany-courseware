/**
 * @internal PBL 对齐结果校验 — 提案节点已映射图谱，本阶段只做审核与路径编排
 */

import { buildCompactUserContext, compactBlueprintPhases, formatCourseInfo } from './pbl-context.js';

/**
 * @param {object} payload
 */
export function buildValidateMatchMessages(payload) {
  const {
    goal = '',
    projectBlueprint = null,
    deliverable = '',
    projectSpec = null,
    linked = [],
  } = payload;

  const nodeBlock = linked.map((n) => {
    const g = n.grade > 0 ? `G${n.grade}` : '拓展';
    return `[${n.index}] ${n.name}(${n.subject || '?'}/${g}/${n.role || 'core'}) ${n.reason || ''} | ${String(n.definition || '').slice(0, 100)}${formatCourseInfo(n)}`;
  }).join('\n');

  const ctx = buildCompactUserContext({ goal, projectSpec, projectBlueprint, deliverable, includeBlueprint: false });
  const phases = compactBlueprintPhases(projectBlueprint, 6);

  const adultOrUni = projectSpec?.gradeLevel === 'adult' || projectSpec?.gradeLevel === 'university'
    || /成人|在职|大学|本科|研究生|工程实施方案|产业级/.test(String(goal || ''));
  const uniHint = adultOrUni ? '大学/成人项目按专业课程覆盖判断：课程要点与项目任务同一专业领域的模块及必要先修均须保留，不得因「只是背景知识」「偏理论」「未直接对应某步操作」剔除；只剔除完全跨专业、明显跑题或重复覆盖的。' : '';
  const system = `路径校验：只用方括号内编号引用节点，不重新编号。剔除跑题、冗余、超龄或无法说明用于哪一步的节点，但不得因学段差异或项目只做定性体验而剔除项目核心主题概念；不凑数量。${uniHint}remove 写 {index,reason}；编排pathOrder/dependsOn/projectPhases/external/techRoute。pathOrder为保留节点的编号数组；dependsOn写{source:先修编号,target:后续编号}，没有依赖返回[]。knowledgeNames仅用保留的节点名；steps≥2条≥15字。只返回JSON。`;

  const user = `${ctx}
${phases ? `阶段:${phases}\n` : ''}
已对齐${linked.length}个：
${nodeBlock}

返回：{"remove":[],"roleUpdates":[],"pathOrder":[],"dependsOn":[],"matched":[],"projectPhases":[],"external":[],"techRoute":"","knowledgeChain":"","summary":""}`;

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}
