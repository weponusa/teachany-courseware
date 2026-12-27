// node scripts/pbl-recall-precision.test.mjs [--baseline=HEAD]
// 读取真实课标，HTTP 请求仅允许本地文件或测试桩。基线仅比较自动关键词排序。
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { test } from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = 'assets/scripts/pbl-path.js';
const read = file => readFileSync(resolve(root, file), 'utf8');
const baseline = process.argv.find(arg => arg.startsWith('--baseline='))?.split('=')[1];
let recallAPI;
async function localFetch(uri, init) {
  if (String(uri).endsWith('/api/pbl/recall') && recallAPI) return recallAPI(JSON.parse(init.body));
  const path = resolve(root, String(uri).split('?')[0]);
  if (!path.startsWith(root) || !existsSync(path) || !statSync(path).isFile()) return new Response('', {status: 404});
  return new Response(readFileSync(path));
}
function builder(code, loadSource = read) {
  const win = {};
  const log = process.env.PBL_VERBOSE ? console : { log() {}, info() {}, warn() {}, error() {}, debug() {} };
  const storage = { getItem: () => null, setItem() {} };
  const load = new Function('window', 'fetch', 'localStorage', 'console', 'PBLTopicAnchors', 'PBLBloom', code);
  for (const file of ['pbl-topic-anchors.js', 'pbl-bloom.js']) {
    new Function('window', loadSource(`assets/scripts/${file}`))(win);
  }
  load(win, localFetch, storage, log, win.PBLTopicAnchors, win.PBLBloom);
  return win.PBLPathBuilder;
}
const b = builder(read(source));
await b.loadUnifiedIndex();
const pool = [...b.unifiedIndex.values()].filter(n => n.system === 'cn' && n.grade >= 7 && n.grade <= 9);
assert.ok(pool.length > 300, '需要本地初中课标');
const node = id => { const n = b.unifiedIndex.get(id); assert.ok(n, id); return n; };
const ids = rows => rows.map(n => n.id);
const cases = [
  ['用一次函数比较两种电话收费方案，找出费用相同的通话时长', 'math-m-linear-function'],
  ['利用光的反射制作潜望镜，解释光路', 'phy-m-light-reflection'],
  ['制作传声筒，研究声音的产生与传播', 'phy-m-sound-generation'],
  ['用欧姆定律测量未知电阻，记录电流和电压', 'phy-m-ohms-law'],
  ['分析土壤湿度数据，确定自动浇水阈值', 'it-m-data-analysis'],
  ['利用液体压强与浮力制作简易密度计', 'phy-m-liquid-pressure-buoyancy'],
  ['研究凸透镜成像规律，制作简易照相机', 'phy-m-lens'],
  ['用杠杆制作简易天平，比较两物体的质量', 'phy-m-simple-machines'],
  ['用平均数比较两组用水量，提交节水建议', 'math-m-data-analysis'],
  ['使用比例尺绘制校园平面图，标注方向和图例', 'geo-m-map-reading'],
  ['为校园读书节写一篇议论文，论证自己的阅读观点', 'chn-m-argumentative-writing-m'],
  ['利用勾股定理测量旗杆高度，核对测量结果', 'math-m-pythagorean-theorem'],
  ['抽样调查全校学生的午餐偏好，估计各类人数', 'math-m-sampling-estimation'],
  ['绘制折线统计图，比较两周的气温变化', 'math-m-data-description'],
];
function plan(goal) {
  return { recommendedSchemeId: 'a', schemes: [{ id: 'a', phases: [{ phase: '实验验证', steps: [goal], knowledgeHints: [] }] }] };
}
function rank(engine, goal) {
  const bp = engine._deriveBlueprintKnowledgeSeeds(goal, plan(goal));
  return engine._autonomousKeywordRecall(goal, bp, null, {pool, limit: 32, selectedSystems: ['cn']});
}
const hits = cases.map(([goal]) => rank(b, goal));
function report(engine, rows) {
  const positions = rows.map((r, i) => ids(r).indexOf(cases[i][1]) + 1);
  console.log(`${engine}: Top1 ${positions.filter(i => i === 1).length}/${cases.length}, Top3 ${positions.filter(i => i > 0 && i <= 3).length}/${cases.length}, ranks (0=miss): ${positions}`);
}
console.log(`Index: ${b.unifiedIndex.size}; CN junior pool: ${pool.length}`);
if (baseline) {
  const original = file => execFileSync('git', ['show', `${baseline}:${file}`], { cwd: root, encoding: 'utf8', maxBuffer: 2048 ** 2 });
  const prev = builder(original(source), original);
  prev.unifiedIndex = b.unifiedIndex;
  prev.systemIndex = b.systemIndex;
  const before = cases.map(([goal]) => rank(prev, goal));
  report(baseline, before);
  for (const i of [0, 4, 6, 10]) console.log(cases[i][0], ...[before, hits].map(list => list[i].slice(0, 3).map(n => n.name).join(' / ')));
}
report('current', hits);
for (const [i, [goal, target]] of cases.entries()) {
  test(goal, () => {
    const row = hits[i][0];
    assert.equal(row?.id, target, `${b._tokenizeGoalTerms(goal)} -> ${hits[i].slice(0, 4).map(n => n.name)}`);
    assert.ok(Number.isFinite(row._fuzzyScore));
    assert.deepEqual(row.prerequisites, node(target).prerequisites);
    assert.deepEqual(row.curriculum_points, node(target).curriculum_points);
    assert.ok(ids(b._directConceptFallback(goal, null, null, pool)).includes(target));
  });
}
const [goal, target] = cases[0];
const main = node(target), other = node('math-m-proportional-function');
test('两个入口使用相同实现', () => assert.ok(read('scripts/pbl-path.js') === read(source)));
test('泛动作、校园场景、非推荐路线不触发跨科误召回', () => {
  assert.deepEqual(rank(b, '确定方案，设计实验，撰写报告'), []);
  assert.ok(!hits[4].some(n => /微生物|真菌|传染病|溶液浓度/.test(n.name) || n.subject === 'history'));
  assert.ok(!hits[10].some(n => n.subject === 'english'));
  const bp = plan(goal);
  bp.schemes.unshift({ id: 'discard', phases: [{ knowledgeHints: ['欧姆定律'] }] });
  bp.schemes[1].phases.push({phase: '撰写报告', steps: ['确定方案']});
  const seeded = b._deriveBlueprintKnowledgeSeeds(goal, bp);
  assert.ok(!b._collectBlueprintHints(seeded).includes('欧姆定律'));
  assert.ok(!seeded.schemes[1].phases[1].knowledgeHints.includes('一次函数'));
  assert.deepEqual(b._autonomousKeywordRecall(goal, null, null, {pool: []}), []);
});
test('不同通道只保留池内真实节点；单通道重复不占名额', () => {
  const ranked = b._rankRecallChannels([main, other], [hits[0].slice(0, 1), [other, other, {id:'unknown'}], null, []], 10);
  assert.deepEqual(ids(ranked), [target, other.id]);
  assert.strictEqual(ranked[0], main);
  assert.equal(b._resolveMatchCandidate({index:'1abc'}, pool), null);
  assert.equal(b._resolveMatchCandidate({index:1, name:main.name}, [main, other]), main);
  assert.equal(b._resolveMatchCandidate({name:main.name}, [main, {...main, id:'duplicate'}]), null);
});
test('学段、指定学科、知识来源和体系限制', () => {
  const scoped = Object.create(b);
  scoped._activeProjectSpec = {gradeLevel:'junior', subjects:['math'], knowledgeSources:{ curriculum:true, k12Graph:false }};
  assert.ok(scoped._passesHardNodeGate({...main, fromCurriculumTree:true}, goal));
  for (const changes of [{grade: 6}, {grade:10}, {subject:'physics'}, {fromCurriculumTree:false, fromK12Graph:true}]) {
    assert.ok(!scoped._passesHardNodeGate({...main, fromCurriculumTree:true, ...changes}, goal));
  }
  const foreign = [...b.unifiedIndex.values()].find(n => n.system !== 'cn');
  assert.ok(foreign);
  assert.deepEqual(scoped._rankRecallChannels([main], [[foreign], [foreign], [foreign], [foreign]], 10), []);
});
test('页面降级保留项目边界，后续请求不继承旧项目', async () => {
  const scoped = Object.create(b);
  const spec = { gradeLevel:'junior', subject:'math', curriculumSystems:['cn'] };
  const result = await scoped.searchByKeywords(goal, ['all'], spec);
  assert.deepEqual(result.systems, ['cn']);
  assert.deepEqual(ids(result.matched), [target]);
  assert.deepEqual((await scoped.searchByKeywords(cases[1][0], ['cn'], spec)).matched, []);
  const second = await scoped.searchByKeywords(cases[1][0], ['cn'], {gradeLevel:'junior'});
  assert.ok(ids(second.matched).includes(cases[1][1]));
  await assert.rejects(scoped.searchByKeywords(goal, ['cn'], {knowledgeSources:{curriculum:false, k12Graph:false}}), /知识来源/);
});
test('地点锚点保留在检索中，但不能据此把气候或地形当作主线', () => {
  const place = '在伦敦为读书节写一篇议论文';
  assert.ok(b._getTopicAnchors(place).recallTerms.includes('英国'));
  assert.ok(!b._directConceptFallback(place, null, null, pool).some(n => n.subject === 'geography'));
});
test('Jev 返回合法、空和异常结果，拒绝越界 ID 和伪造学科', async () => {
  const scoped = Object.create(b);
  scoped._activeProjectSpec = {gradeLevel:'junior', task:goal, subject:'math'};
  const requests = [];
  const recall = () => scoped._jevCatalogRecall(goal, plan(goal), ['cn'], pool);
  recallAPI = ({items}) => {
    requests.push(items);
    return Response.json({scores:[{id:'fake',noul:1}, ...items.filter(n => n.id === target).map(n => ({...n, subject:'wrong', noul:0.93}))]});
  };
  try {
    assert.deepEqual(ids(await recall()), [target]);
    assert.ok(requests.every(items => items.length <= 36 && items.every(n => n.subject === 'math')));
    recallAPI = () => Response.json({scores:[]});
    assert.equal(await recall(), null);
    recallAPI = () => { throw Error('offline'); };
    assert.equal(await recall(), null);
  } finally { recallAPI = null; }
});
test('空提案是有效结论；接口异常才降级；备用请求最多 50 项', async () => {
  const scoped = Object.create(b);
  const stages = [];
  scoped._callPBLAnalyzeStage = async stage => { stages.push(stage); return '{"proposed":[]}'; };
  const run = rows => scoped._runCurriculumProposeValidatePipeline(goal, rows, plan(goal), null, null);
  assert.deepEqual((await run([])).matched, []);
  const empty = await run([main]);
  assert.deepEqual(empty.matched, []);
  assert.deepEqual(empty.external, []);
  assert.deepEqual(stages, ['propose-curriculum']);
  let sent;
  scoped._callPBLAnalyzeStage = async (stage, body) => {
    if (stage === 'propose-curriculum') throw Error('offline');
    sent = body.candidates.length;
    return 'invalid json';
  };
  const fallback = await run([main, ...pool.filter(n => n.id !== target)]);
  assert.equal(sent, 50);
  assert.deepEqual(ids(fallback.matched), [target]);
  scoped._callPBLAnalyzeStage = async () => '{"matched":[]}';
  assert.deepEqual((await scoped._llmMatchStage(goal, [main])).matched, []);
});
test('局部编号转 ID、二审剔除、依赖反转与全部否决', async () => {
  const scoped = Object.create(b);
  const third = node('math-m-data-description');
  const stage = scoped._applyValidateMatchResult([other, third, main], {dependsOn:[{source:2,target:0},{source:1,target:0},{source:'0bad',target:2}]}, goal, plan(goal), null);
  const kept = scoped._applyRelevanceVerification(stage, [main, other, third], [{index:1}]);
  assert.deepEqual(kept.rejectedIds, [third.id]);
  assert.equal(kept.dependsOnLinks.length, 1);
  scoped._ruleCheckDepEdge = () => null;
  const actions = [];
  scoped._callPBLAnalyzeStage = async (step, body) => {
    actions.push([step, body.edges[0].sourceName, body.edges[0].targetName]);
    return JSON.stringify({edges:[{id:body.edges[0].id, verdict:actions.length === 1 ? 'reversed' : 'invalid'}]});
  };
  const verify = () => scoped._verifyMatchedLinks(goal, kept.matched, kept.dependsOnLinks);
  assert.deepEqual(await verify(), [{source:other.id, target:main.id, type:'prerequisite'}]);
  assert.deepEqual(await verify(), []);
  assert.deepEqual(actions[0], ['verify-deps', main.name, other.name]);
});
test('被否决的先修、跨体系先修不能通过扩图回流', () => {
  const scoped = Object.create(b);
  const foreign = {...other, id:'foreign', system:'ap'};
  scoped.unifiedIndex = new Map([[main.id, {...main, prerequisites:[other.id, foreign.id]}], [other.id, other], [foreign.id, foreign]]);
  scoped._shouldAttachPrerequisite = () => true;
  const graph = scoped._buildRichMainlineGraph([main], [], goal, [], [], {rejectedIds:[other.id], activeSystems:['cn']});
  assert.deepEqual(ids(graph.nodes), [main.id]);
});
for (const mode of ['keep', 'reject', 'empty']) {
  test(`端到端模拟：${mode}，图谱、知识链及阶段一致`, async () => {
    const scoped = Object.create(b);
    const bp = plan(goal);
    bp.knowledgeChain = '一次函数 → 欧姆定律';
    scoped._llmDecomposeStage = async () => bp;
    const calls = [];
    scoped._callPBLAnalyzeStage = async (stage, payload) => {
      calls.push(stage);
      if (stage === 'filter') return JSON.stringify({ subjects:['math'], bloomCeiling:6 });
      if (stage === 'propose-curriculum') {
        const index = payload.candidates.findIndex(n => n.name === main.name);
        return JSON.stringify({proposed:mode === 'empty' ? [] : [{index, role:'core'}]});
      }
      if (stage === 'review-curriculum') return JSON.stringify({remove:mode === 'reject' ? payload.nodes.map(n => ({index:n.index})) : []});
      return '{}';
    };
    const result = await scoped.analyzePBLGoal(goal, ['cn'], null, { projectSpec:{gradeLevel:'junior',subject:'math'} });
    // review-curriculum 不能把课内节点删光：全删视为过度剔除，保留检讨前集合。
    const expected = mode === 'empty' ? [] : [target];
    assert.deepEqual(ids(result.matched), expected);
    assert.deepEqual(result.selectedKnowledgeIds, expected);
    assert.ok(result.projectPhases.length);
    assert.deepEqual(result.projectPhases.flatMap(p => p.nodeIds), expected);
    assert.equal(result.knowledgeChain, expected.length ? main.name : '');
    assert.ok(result.candidateNodes.every(n => n.subject === 'math' && n.system === 'cn'));
    if (mode === 'reject') {
      assert.ok(ids(result.candidateNodes).includes(target));
      assert.ok(!(result.relevanceAudit.output.reviewRemovedIds || []).includes(target));
    }
    if (mode === 'empty') assert.ok(!calls.includes('match') && !calls.includes('validate-match'));
    if (mode !== 'empty') assert.ok(calls.includes('review-curriculum'));
    const kept = new Set(ids(result.graphData.nodes));
    for (const link of result.graphData.links) assert.ok(kept.has(link.source) && kept.has(link.target));
  });
}
test('模型返回 [n] 编号、数组知识链与“保留”条目时解析正确', async () => {
  assert.equal(b._parseMatchIndex({ index: '[3]' }, 5), 3);
  assert.equal(b._parseMatchIndex({ index: ' 2 ' }, 5), 2);
  assert.equal(b._parseMatchIndex({ index: '（4）' }, 5), 4);
  assert.equal(b._parseMatchIndex({ index: '1abc' }, 5), -1);
  assert.equal(b._parseMatchIndex({ index: '[9]' }, 5), -1);
  assert.equal(b._parseMatchIndex('[0]', 5), 0);
  assert.equal(b._parseMatchIndex(' 2 ', 5), 2);
  assert.equal(b._parseMatchIndex(3, 5), 3);
  assert.equal(b._parseMatchIndex('[x]', 5), -1);
  const stage = b._applyValidateMatchResult(
    [main, other],
    {
      knowledgeChain: ['一次函数', '欧姆定律'],
      techRoute: ['第一步', '第二步'],
      remove: [{ index: '[1]', reason: '与本项目无关' }],
    },
    goal, plan(goal), null,
  );
  assert.equal(stage.knowledgeChain, '一次函数 → 欧姆定律');
  assert.equal(stage.techRoute, '第一步\n第二步');
  assert.deepEqual(ids(stage.matched), [target]);

  const scoped = Object.create(b);
  scoped._callPBLAnalyzeStage = async () => JSON.stringify({
    remove: [
      { index: '[1]', reason: '与前一节点重复' },
      { index: '[0]', reason: '保留，核心支撑' },
    ],
    summary: '',
  });
  const s2 = {
    matched: [{ ...main }, { ...other }],
    rejectedIds: [],
    pathOrderIds: [main.id, other.id],
    dependsOnLinks: [],
  };
  const verified = await scoped._llmVerifyRelevanceStage(goal, s2, [main, other], null, plan(goal));
  assert.deepEqual(ids(verified.matched), [target]);

  scoped._callPBLAnalyzeStage = async () => JSON.stringify({
    remove: [
      { index: '[0]', reason: '保留，核心支撑' },
      { index: '[1]', reason: '跑题且重复' },
    ],
    summary: '',
  });
  const reviewed = await scoped._llmReviewCurriculumStage(
    goal,
    [{ ...main, layer: 'matched' }, { ...other, layer: 'matched' }],
    plan(goal), null,
  );
  assert.deepEqual(ids(reviewed.nodes), [target]);
  assert.deepEqual(ids(reviewed.removed), [other.id]);
  scoped._callPBLAnalyzeStage = async () => JSON.stringify({ remove: ['[1]'], summary: '' });
  const reviewedString = await scoped._llmReviewCurriculumStage(
    goal,
    [{ ...main, layer: 'matched' }, { ...other, layer: 'matched' }],
    plan(goal), null,
  );
  assert.deepEqual(ids(reviewedString.nodes), [target]);
});
test('模型给出的阶段知识词优先于步骤文本中的课标词', () => {
  const bp = plan(goal);
  bp.schemes[0].phases[0].knowledgeHints = ['欧姆定律', '电流'];
  bp.schemes[0].phases[0].steps = ['按矩阵和时间顺序记录学科数据'];
  const seeded = b._deriveBlueprintKnowledgeSeeds(goal, bp);
  assert.deepEqual(seeded.schemes[0].phases[0].knowledgeHints.slice(0, 2), ['欧姆定律', '电流']);
  assert.ok(seeded.schemes[0].phases[0].knowledgeHints.length <= 6);
});
test('mandatory 指定节点从 goal/projectSpec 解析并锁定保留', async () => {
  const mandatoryIds = ['chn-e-char-recognition-1', 'sci-e-object-properties', 'it-e-online-experience'];
  mandatoryIds.forEach(node);
  const mandatoryGoal = `小学｜跨学科｜小学1年级｜主题:我们的家｜mandatory:${mandatoryIds.join(',')}｜产出:研究报告`;
  assert.deepEqual(b._extractMandatoryNodeIds(mandatoryGoal, null), mandatoryIds);
  assert.deepEqual(b._extractMandatoryNodeIds('无', { mandatoryNodeIds: [mandatoryIds[0]] }), [mandatoryIds[0]]);
  assert.deepEqual(b._extractMandatoryNodeIds('没有指定', null), []);

  const scoped = Object.create(b);
  scoped._activeProjectSpec = { gradeLevel: 'primary', subject: 'cross' };
  const stage2 = { matched: [], rejectedIds: [mandatoryIds[1]], pathOrderIds: [], dependsOnLinks: [] };
  const info = scoped._mergeMandatoryNodes(stage2, mandatoryGoal);
  assert.deepEqual(info.requested, mandatoryIds);
  assert.deepEqual(info.added, mandatoryIds);
  assert.deepEqual(info.missing, []);
  assert.deepEqual(ids(stage2.matched), mandatoryIds);
  assert.ok(stage2.matched.every(n => n._manualSelected && n.pblRole === 'core'));
  assert.ok(!stage2.rejectedIds.includes(mandatoryIds[1]));

  // 未知 ID 记录在 missing，不影响其余节点
  const partial = { matched: [], rejectedIds: [] };
  const partialInfo = scoped._mergeMandatoryNodes(partial, 'mandatory:not-a-real-node,chn-e-char-recognition-1');
  assert.deepEqual(partialInfo.missing, ['not-a-real-node']);
  assert.deepEqual(partialInfo.added, ['chn-e-char-recognition-1']);

  // 二次检讨试图剔除 mandatory 节点时保留
  scoped._callPBLAnalyzeStage = async () => JSON.stringify({ remove: [{ index: '[0]', reason: '无关' }], summary: '' });
  const protectedNode = { ...node(mandatoryIds[0]), _manualSelected: true, layer: 'matched' };
  const reviewed = await scoped._llmReviewCurriculumStage(mandatoryGoal, [protectedNode], plan(mandatoryGoal), null);
  assert.deepEqual(ids(reviewed.nodes), [mandatoryIds[0]]);
  assert.deepEqual(reviewed.removed, []);
});

test('二次检讨与相关性二审都不会把节点删光', async () => {
  const scoped = Object.create(b);
  const neutralGoal = '通过实验比较不同材料的导热性能';
  scoped._callPBLAnalyzeStage = async () => JSON.stringify({
    remove: [{ index: '[0]', reason: '跑题' }, { index: '[1]', reason: '重复' }], summary: '',
  });
  const nodes = [{ ...main, layer: 'matched' }, { ...other, layer: 'matched' }];
  const reviewed = await scoped._llmReviewCurriculumStage(neutralGoal, nodes, plan(neutralGoal), null);
  assert.deepEqual(ids(reviewed.nodes), [main.id, other.id]);
  assert.deepEqual(reviewed.removed, []);

  scoped._activeProjectSpec = { gradeLevel: 'junior', subject: 'math' };
  const stage2 = {
    matched: [{ ...main }, { ...other }],
    rejectedIds: [], pathOrderIds: [], dependsOnLinks: [],
  };
  const verified = await scoped._llmVerifyRelevanceStage(neutralGoal, stage2, [main, other], null, plan(neutralGoal));
  assert.deepEqual(ids(verified.matched), [main.id, other.id]);
});

test('混入 remove 的保留理由与核心主题节点不被剔除', () => {
  assert.equal(b._isExplicitKeepReason('必须保留：项目核心概念'), true);
  assert.equal(b._isExplicitKeepReason('属于概念误用，应剔除。'), false);
  assert.equal(b._isExplicitKeepReason('应保留更贴合的[2]，剔除本条'), false);
  assert.equal(b._isExplicitKeepReason('缺之无法完成制作'), true);
  const sound = node('sci-e-sound');
  const protectedIds = b._coreTopicProtectedIds('小学｜跨学科｜打造小小声音实验室，探索声音高低与响亮', [sound]);
  assert.ok(protectedIds.has(sound.id));
  assert.equal(b._coreTopicProtectedIds('完成一项综合探究活动并提交报告', [sound]).has(sound.id), false);
  // 只与目标共享泛化二级词（如“函数”）不构成核心主题保护
  assert.equal(b._coreTopicProtectedIds(goal, [other]).has(other.id), false);
  assert.ok(b._coreTopicProtectedIds(goal, [main]).has(main.id));
});

test('真实的动手类步骤不被误判为空话，初稿可用时保留 LLM 原生拆解', () => {
  const goal = '学段：小学｜跨学科｜为孩子打造一个小小声音实验室｜产出:手工作品';
  const blueprint = {
    drivingQuestion: '声音的高低与响亮由什么决定？',
    recommendedSchemeId: 'A',
    schemes: [{
      id: 'A', name: '结构变量对照路线',
      phases: [
        { phase: '乐器制作与命名', steps: [
          '用纸杯和橡皮筋制作第一件乐器，拉紧橡皮筋并固定，命名为‘弹音盒’，记录橡皮筋数量与固定方式',
          '用纸盒和吸管制作第二件乐器，留不同大小开口，命名为‘吹风筒’，记录开口直径与吸管长度',
        ] },
        { phase: '声音高低探索', steps: [
          '对‘弹音盒’逐次增加橡皮筋数量（1根→2根→3根），用‘高、中、低’三级描述声音变化，重复3次取一致结果',
          '对‘吹风筒’逐次缩短吸管长度（10cm→7cm→5cm），用‘高、中、低’三级描述声音变化，重复3次取一致结果',
        ] },
        { phase: '声音响亮探索', steps: [
          '在‘弹音盒’上放置0粒、3粒、6粒米粒，用‘响、一般、轻’三级描述声音大小，重复3次取一致结果',
          '在‘吹风筒’上用纸片封住1/4、1/2、3/4开口，用‘响、一般、轻’三级描述声音大小，重复3次取一致结果',
        ] },
        { phase: '音乐会编排与录制', steps: [
          '根据声音特点安排三件乐器演奏顺序，每件演奏5秒，录制一段不超过1分钟的家庭音乐会视频',
          '全班每人投1票：‘哪个物品最像你的家？’，用贴纸贴在班级投票表上（物品A/B/C/D/E）',
        ] },
      ],
    }],
  };
  assert.equal(b._isHollowStep(blueprint.schemes[0].phases[0].steps[0]), false);
  assert.equal(b._isHollowStep('选择三种喷嘴口径（18mm、22mm、26mm）与五种注水量（100mL、150mL、200mL），组合出15种方案'), false);
  assert.equal(b._isHollowStep('进行探究活动'), true);
  assert.equal(b._isHollowStep('查阅资料并分析'), true);
  assert.equal(b._isUsableLlmBlueprint(blueprint, goal), true);
});

test('K12 优先、大学可选：混合池召回中 K12 同分排前，纯大学池不受影响', () => {
  const k12Node = node('math-m-linear-function');
  const uniNode = node('ce-foundation-design');
  assert.ok(uniNode && b._isUniversityLayerNode(uniNode));
  assert.equal(b._isUniversityLayerNode(k12Node), false);
  const mixed = [k12Node, uniNode];
  // 词项/语义通道各给两者相同票数：大学节点按乘子降权后 K12 排前
  const ranked = b._rankRecallChannels(mixed, [
    [{ id: k12Node.id, _fuzzyScore: 20 }, { id: uniNode.id, _fuzzyScore: 20 }],
    [{ id: k12Node.id }, { id: uniNode.id }],
  ], 10);
  assert.deepEqual(ids(ranked), [k12Node.id, uniNode.id]);
  // 纯大学池（明确大学/成人项目的候选池）不做惩罚，原顺序保留
  const uniOnly = b._rankRecallChannels([uniNode], [[{ id: uniNode.id }]], 5);
  assert.deepEqual(ids(uniOnly), [uniNode.id]);
  // 纯 K12 池结果不受影响
  const k12Only = b._rankRecallChannels([k12Node], [[{ id: k12Node.id }]], 5);
  assert.deepEqual(ids(k12Only), [k12Node.id]);
});

test('K12 优先、大学可选：混合列表按比例封顶大学层，K12 不足时回补', () => {
  const k12Nodes = pool.slice(0, 6);
  const uniNodes = [node('ce-foundation-design'), node('ce-soil-mechanics'), node('ce-beam-analysis')];
  const mixed = [uniNodes[0], k12Nodes[0], uniNodes[1], k12Nodes[1], uniNodes[2], k12Nodes[2], k12Nodes[3], k12Nodes[4], k12Nodes[5]];
  const out = b._applyK12FirstOrder(mixed, 6, { universityShare: 0.35 });
  assert.equal(out.length, 6);
  const uniOut = out.filter(n => b._isUniversityLayerNode(n)).length;
  assert.equal(uniOut, 2, '6 × 0.35 向下取整为 2 个大学层名额');
  assert.equal(out.filter(n => !b._isUniversityLayerNode(n)).length, 4);
  // 纯 K12 / 纯大学列表：顺序与截断完全不变
  assert.deepEqual(ids(b._applyK12FirstOrder(k12Nodes, 3)), ids(k12Nodes.slice(0, 3)));
  assert.deepEqual(ids(b._applyK12FirstOrder(uniNodes, 2)), ids(uniNodes.slice(0, 2)));
  // K12 只有 1 个时，剩余名额由大学层节点回补（输入已按相关性排序，K12 在首位）
  const refill = b._applyK12FirstOrder([k12Nodes[0], uniNodes[0], uniNodes[1], uniNodes[2]], 4, { universityShare: 0.35 });
  assert.equal(refill.length, 4);
  assert.equal(refill.filter(n => b._isUniversityLayerNode(n)).length, 3);
  assert.equal(b._isUniversityLayerNode(refill[0]), false, '输入首位 K12 保持在最前');
});

test('K12 优先、大学可选：final matched 裁剪锁定 mandatory 并限制大学层占比', () => {
  const k12Nodes = pool.slice(0, 4).map(n => ({ ...n, confidence: 0.8 }));
  const uniNodes = [node('ce-foundation-design'), node('ce-soil-mechanics'), node('ce-beam-analysis')]
    .map(n => ({ ...n, confidence: 0.95 }));
  const matched = [...uniNodes, ...k12Nodes];
  const trimmed = b._trimMatchedK12First(matched, 5);
  assert.equal(trimmed.length, 5);
  assert.equal(trimmed.filter(n => b._isUniversityLayerNode(n)).length, 2, '5 × 0.4 向下取整为 2');
  assert.ok(trimmed.filter(n => !b._isUniversityLayerNode(n)).length === 3);
  // mandatory 节点不参与裁剪，即使它属于大学层
  const mandatoryUni = { ...uniNodes[0], _manualSelected: true };
  const withMandatory = b._trimMatchedK12First([...k12Nodes.slice(0, 1), mandatoryUni, ...k12Nodes.slice(1, 2), ...uniNodes.slice(1)], 2);
  assert.ok(withMandatory.some(n => n.id === mandatoryUni.id), 'mandatory 大学节点必须保留');
  assert.equal(withMandatory.length, 2);
  // 纯大学 matched（大学/成人项目）不受占比限制
  const uniOnly = b._trimMatchedK12First(uniNodes, 3);
  assert.equal(uniOnly.length, 3);
});
