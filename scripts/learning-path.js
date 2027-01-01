/**
 * TeachAny 学习路径系统 v2.1（图谱分层版）
 * 数据来自 data/nodes-metadata.json（课标树权威快照，约 9684 节点）+ registry.json。
 * 旧版把「完整祖先闭包」DFS 展平成一条 → 链，且后续树按分支复制 visited 导致重复，
 * 会让依赖极少的知识点看起来要学上百个前置。v2.1 改为：
 *   1. 前置按图谱依赖距离 BFS 分层，只展示最近 3 层 / 每层 8 个，同层为并列依赖；
 *   2. 完整祖先闭包只作为统计与可折叠清单，不再冒充线性学习顺序；
 *   3. 后续树共享 visited 全局去重，限深 2 层、每节点限 6 个直接后继；
 *   4. 跨学科前置单独成区，不并入本学科前置链。
 * 课标树与增强层（hard 前置）仍是唯一权威边来源，本文件不新增/编造依赖。
 */

class LearningPathSystem {
  constructor() {
    this.nodeIndex = new Map();       // node_id -> 完整节点信息
    this.courseIndex = new Map();      // node_id -> 课件列表
    this.reverseIndex = new Map();    // node_id -> 哪些节点以它为前置
    this.pathCache = new Map();       // 路径缓存（nodeId -> 完整路径数据）
    this.subjectMap = new Map();      // subject -> [nodeIds]
    this.gradeMap = new Map();        // grade -> [nodeIds]
    this.domainMap = new Map();       // subject::domain -> [nodeIds]（避免跨学科 domain 串台）
    this.MAX_PARALLEL = 6;
    // v2.1 展示边界：只约束「展示多少」，不改动图数据本身
    this.MAX_PREREQ_DEPTH = 3;        // 前置只展示最近 3 层祖先
    this.MAX_PREREQ_PER_LAYER = 8;    // 每层最多 8 个并列依赖
    this.MAX_CROSS_SUBJECT = 12;      // 跨学科参考最多 12 个
    this.MAX_ANCESTORS_LISTED = 200;  // 可展开的完整祖先清单上限
    this.MAX_NEXT_DEPTH = 2;          // 后续树 2 层
    this.MAX_NEXT_PER_NODE = 6;       // 每个节点最多 6 个直接后续
    this.initialized = false;
    this.initializing = false;
    this._initPromise = null;
    this.stats = null;
  }

  /**
   * 初始化系统：加载全部数据并预计算
   */
  async initialize() {
    if (this.initialized) return;
    if (this.initializing) return this._initPromise;

    this.initializing = true;
    this._initPromise = this._doInitialize();
    return this._initPromise;
  }

  async _doInitialize() {
    const t0 = performance.now();
    console.log('[LearningPath] 开始初始化...');

    try {
      // 1. 并行加载节点元数据和课件注册表
      const [nodesData, registryData] = await Promise.all([
        this._fetchJSON('./data/nodes-metadata.json'),
        this._fetchJSON('./registry.json'),
        window.TeachAnyHub ? window.TeachAnyHub.init().catch(() => {}) : Promise.resolve(),
      ]);

      // 2. 构建节点索引
      this._buildNodeIndex(nodesData);
      this.stats = nodesData.stats;

      // 3. 构建课件索引
      this._buildCourseIndex(registryData);

      // 4. 构建反向索引（后继 → 前置）
      this._buildReverseIndex();

      // 4.5 叠加自有增强层：仅 hard 并入路径链；soft 不阻塞
      await this._applyEnrichmentOverlay();

      // 5. 构建分类索引
      this._buildCategoryIndices();

      // 6. 预计算所有路径
      this._precomputeAllPaths();

      this.initialized = true;
      this.initializing = false;

      const elapsed = (performance.now() - t0).toFixed(0);
      console.log(`[LearningPath] ✅ 初始化完成 (${elapsed}ms)`);
      console.log(`  节点: ${this.nodeIndex.size}`);
      console.log(`  课件覆盖: ${this.courseIndex.size} 个节点`);
      console.log(`  路径缓存: ${this.pathCache.size} 条`);
    } catch (error) {
      this.initializing = false;
      console.error('[LearningPath] ❌ 初始化失败:', error);
      throw error;
    }
  }

  _ensureEnrichment() {
    if (window.TeachAnyNodeEnrichment) return window.TeachAnyNodeEnrichment.load();
    return new Promise((resolve) => {
      const existing = document.querySelector('script[data-teachany-neo]');
      if (existing) {
        existing.addEventListener('load', () => {
          (window.TeachAnyNodeEnrichment ? window.TeachAnyNodeEnrichment.load() : Promise.resolve(null)).then(resolve);
        });
        return;
      }
      const s = document.createElement('script');
      s.src = '/assets/scripts/teachany-node-enrichment.js?v=neo-1';
      s.async = true;
      s.dataset.teachanyNeo = '1';
      s.onload = () => {
        (window.TeachAnyNodeEnrichment ? window.TeachAnyNodeEnrichment.load() : Promise.resolve(null)).then(resolve);
      };
      s.onerror = () => resolve(null);
      document.head.appendChild(s);
    });
  }

  async _applyEnrichmentOverlay() {
    try {
      await this._ensureEnrichment();
      const neo = window.TeachAnyNodeEnrichment;
      if (!neo) return;
      let hardAdded = 0;
      this.nodeIndex.forEach((node, nodeId) => {
        const merged = neo.mergePrerequisiteIds(nodeId, node.prerequisites);
        (merged.hard || []).forEach((pid) => {
          if (!pid || !this.nodeIndex.has(pid)) return;
          if (!node.prerequisites.includes(pid)) {
            node.prerequisites.push(pid);
            hardAdded += 1;
          }
        });
        node._enrichmentSoft = merged.soft || [];
      });
      if (hardAdded) console.log(`[LearningPath] 增强层 hard 前置补齐 ${hardAdded} 条`);
    } catch (e) {
      console.warn('[LearningPath] 增强层跳过:', e && e.message);
    }
  }

  // ─── 数据加载 ─────────────────────────────────

  async _fetchJSON(url) {
    // v7.9.14：对大文件（nodes-metadata / registry）加 localStorage 缓存，TTL 1小时
    const CACHE_TTL = 3600000;
    // v7.11.1: bump cache namespace after registry/courseware URL cleanup
    const cacheKey = 'teachany_lp_cache_v3_' + url.replace(/[^a-z0-9]/gi, '_');
    try {
      const cached = localStorage.getItem(cacheKey);
      if (cached) {
        const { ts, data } = JSON.parse(cached);
        if (Date.now() - ts < CACHE_TTL) return data;
      }
    } catch (e) { /* localStorage 不可用，忽略 */ }

    const response = await fetch(url);
    if (!response.ok) throw new Error(`Fetch ${url}: HTTP ${response.status}`);
    const data = await response.json();

    try {
      localStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), data }));
    } catch (e) { /* 存储满了，忽略 */ }
    return data;
  }

  _buildNodeIndex(nodesData) {
    const nodes = nodesData.nodes || [];
    nodes.forEach(node => {
      // 统一字段名
      const normalized = {
        id: node.id,
        name: node.name,
        subject: node.subject,
        domain: node.domain,
        grade: parseInt(node.grade) || 0,
        graph_path: node.graph_path || '',
        definition: node.definition || '',
        key_concepts: node.key_concepts || [],
        difficulty: node.difficulty || 0,
        // 关系字段
        prerequisites: node.prerequisites || [],
        nextSteps: node.next_steps || [],
        relatedNodes: node.related_nodes || []
      };
      this.nodeIndex.set(node.id, normalized);
    });
    console.log(`[LearningPath] 加载 ${this.nodeIndex.size} 个节点`);
  }

  _buildCourseIndex(registryData) {
    const courses = registryData.courses || [];
    courses.forEach(course => {
      const nodeId = course.node_id;
      if (nodeId) {
        if (!this.courseIndex.has(nodeId)) {
          this.courseIndex.set(nodeId, []);
        }
        this.courseIndex.get(nodeId).push(course);
      }
    });
    console.log(`[LearningPath] 课件覆盖 ${this.courseIndex.size} 个节点`);
  }

  // ─── 索引构建 ─────────────────────────────────

  _buildReverseIndex() {
    // 反向索引：nextSteps[child] → parent
    this.nodeIndex.forEach((node, nodeId) => {
      // 从 nextSteps 建立反向（谁的后续是我 → 它是我的前置）
      if (node.nextSteps) {
        node.nextSteps.forEach(nextId => {
          if (!this.reverseIndex.has(nextId)) {
            this.reverseIndex.set(nextId, new Set());
          }
          this.reverseIndex.get(nextId).add(nodeId);
        });
      }

      // 从 prerequisites 建立正向补充（如果图谱中明确声明了前置）
      if (node.prerequisites) {
        node.prerequisites.forEach(preId => {
          if (!this.reverseIndex.has(nodeId)) {
            this.reverseIndex.set(nodeId, new Set());
          }
          this.reverseIndex.get(nodeId).add(preId);

          // 同时补充前置节点的 nextSteps
          const preNode = this.nodeIndex.get(preId);
          if (preNode && !preNode.nextSteps.includes(nodeId)) {
            preNode.nextSteps.push(nodeId);
          }
        });
      }
    });

    // 合并反向索引到节点的 prerequisites
    this.reverseIndex.forEach((parentIds, nodeId) => {
      const node = this.nodeIndex.get(nodeId);
      if (node) {
        parentIds.forEach(pid => {
          if (!node.prerequisites.includes(pid)) {
            node.prerequisites.push(pid);
          }
        });
      }
    });

    console.log(`[LearningPath] 反向索引: ${this.reverseIndex.size} 个节点有前置`);
  }

  _buildCategoryIndices() {
    this.nodeIndex.forEach((node, nodeId) => {
      // 按学科
      if (!this.subjectMap.has(node.subject)) {
        this.subjectMap.set(node.subject, []);
      }
      this.subjectMap.get(node.subject).push(nodeId);

      // 按年级
      const grade = node.grade;
      if (!this.gradeMap.has(grade)) {
        this.gradeMap.set(grade, []);
      }
      this.gradeMap.get(grade).push(nodeId);

      // 按学科+领域（domain id 会跨学科重复，如 interpersonal / vocabulary）
      const domainKey = `${node.subject || ''}::${node.domain || ''}`;
      if (!this.domainMap.has(domainKey)) {
        this.domainMap.set(domainKey, []);
      }
      this.domainMap.get(domainKey).push(nodeId);
    });
  }

  // ─── 预计算路径 ─────────────────────────────────

  _precomputeAllPaths() {
    const t0 = performance.now();
    
    this.nodeIndex.forEach((node, nodeId) => {
      const path = this._computePath(nodeId);
      this.pathCache.set(nodeId, path);
    });

    const elapsed = (performance.now() - t0).toFixed(0);
    console.log(`[LearningPath] 预计算 ${this.pathCache.size} 条路径 (${elapsed}ms)`);
  }

  _computePath(nodeId) {
    const node = this.nodeIndex.get(nodeId);
    if (!node) return null;

    // 1. 前置：按图谱依赖距离 BFS 分层（近 → 远），不再 DFS 展平成假链
    const prereqData = this._getPrerequisiteLayers(nodeId);
    const prerequisites = prereqData.flat;

    // 2. 后续学习方向（共享 visited 全局去重，限深/限宽）
    const nextSteps = this._getNextSteps(nodeId, this.MAX_NEXT_DEPTH, new Set());

    // 3. 并列知识点（同学科·同主题·同年级，排除前序/后续，最多 6 个）
    const parallel = this._getParallelNodes(nodeId);

    // 4. 跨学段链（跨越小学→初中→高中的知识链，基于已收敛的展示集）
    const crossGrade = this._getCrossGradeInfo(prerequisites, node, nextSteps);

    // 5. 可用课件
    const coursewares = this.courseIndex.get(nodeId) || [];

    return {
      current: {
        ...node,
        coursewares
      },
      // 兼容旧字段：现在是「由近及远、已收敛」的展示集，不是完整闭包
      prerequisites,
      prerequisiteLayers: prereqData.layers,
      crossSubjectPrerequisites: prereqData.crossSubject,
      ancestors: prereqData.ancestors,
      nextSteps,
      parallel,
      crossGrade,
      summary: {
        prerequisiteCount: prerequisites.length,
        layerCount: prereqData.layers.length,
        ancestorCount: prereqData.ancestorCount,
        crossSubjectCount: prereqData.crossSubject.length,
        nextStepCount: this._countNextSteps(nextSteps),
        parallelCount: parallel.length,
        coursewareCount: coursewares.length,
        hasPrerequisites: prerequisites.length > 0,
        hasNextSteps: nextSteps.length > 0
      }
    };
  }

  /** 统一的路径节点卡片（只带展示字段，不改动 nodeIndex） */
  _pathCard(preNode, depth) {
    return {
      id: preNode.id,
      name: preNode.name,
      subject: preNode.subject,
      domain: preNode.domain,
      grade: preNode.grade,
      definition: preNode.definition,
      depth: depth || 0,
      hasCourseware: this.courseIndex.has(preNode.id),
      coursewareCount: (this.courseIndex.get(preNode.id) || []).length
    };
  }

  /**
   * 前置分层（v2.1 核心）
   *  - ancestors: 完整祖先闭包（共享 visited 的 BFS，只用于统计/可折叠清单）
   *  - layers: 展示用分层，第 1 层 = 直接前置，同层为并列依赖而非先后顺序
   *  - crossSubject: 跨学科依赖单独成区，且不继续向外穿透其他学科
   *  - flat: 由近及远的展示集，兼容旧字段
   */
  _getPrerequisiteLayers(nodeId) {
    const node = this.nodeIndex.get(nodeId);
    if (!node) return { layers: [], flat: [], crossSubject: [], ancestors: [], ancestorCount: 0 };

    const subject = node.subject;
    const ancestors = [];
    const ancestorSeen = new Set([nodeId]);
    let ancestorQueue = [nodeId];

    // (a) 完整闭包：不限学科、不限深度，仅统计与折叠清单
    while (ancestorQueue.length > 0) {
      const nextQueue = [];
      for (const curId of ancestorQueue) {
        const cur = this.nodeIndex.get(curId);
        if (!cur) continue;
        for (const pid of cur.prerequisites) {
          if (ancestorSeen.has(pid) || !this.nodeIndex.has(pid)) continue;
          ancestorSeen.add(pid);
          const preNode = this.nodeIndex.get(pid);
          if (ancestors.length < this.MAX_ANCESTORS_LISTED) {
            ancestors.push(this._pathCard(preNode, 0));
          }
          nextQueue.push(pid);
        }
      }
      ancestorQueue = nextQueue;
    }

    // (b) 分层展示：本学科最近 N 层，跨学科不穿透
    const layers = [];
    const crossSubject = [];
    const seen = new Set([nodeId]);
    let frontier = [nodeId];

    for (let depth = 1; depth <= this.MAX_PREREQ_DEPTH && frontier.length > 0; depth++) {
      const bucket = [];
      const nextFrontier = [];
      for (const curId of frontier) {
        const cur = this.nodeIndex.get(curId);
        if (!cur) continue;
        for (const pid of cur.prerequisites) {
          if (seen.has(pid) || !this.nodeIndex.has(pid)) continue;
          seen.add(pid);
          const preNode = this.nodeIndex.get(pid);
          if (preNode.subject !== subject) {
            if (crossSubject.length < this.MAX_CROSS_SUBJECT) {
              crossSubject.push(this._pathCard(preNode, depth));
            }
            continue; // 不跨学科继续向上穿透
          }
          if (bucket.length < this.MAX_PREREQ_PER_LAYER) {
            bucket.push(this._pathCard(preNode, depth));
          }
          nextFrontier.push(pid);
        }
      }
      if (bucket.length > 0) {
        // 同层内按年级由高到低（越接近当前学段越先看到），课件优先
        bucket.sort((a, b) => (b.grade - a.grade)
          || (Number(b.hasCourseware) - Number(a.hasCourseware))
          || a.name.localeCompare(b.name, 'zh'));
        layers.push({ depth, nodes: bucket });
      }
      frontier = nextFrontier;
    }

    return {
      layers,
      flat: layers.flatMap(layer => layer.nodes),
      crossSubject,
      ancestors,
      ancestorCount: ancestorSeen.size - 1
    };
  }

  _getNextSteps(nodeId, depth, visited) {
    if (visited.has(nodeId)) return [];
    // 先登记再判深度：叶子节点也会被记录，避免跨分支重复
    visited.add(nodeId);
    if (depth <= 0) return [];

    const node = this.nodeIndex.get(nodeId);
    if (!node || node.nextSteps.length === 0) return [];

    // 同学科优先、年级相邻优先、有课件优先，再限宽，避免后续树爆炸
    const ranked = node.nextSteps
      .filter(nextId => this.nodeIndex.has(nextId))
      .map(nextId => this.nodeIndex.get(nextId))
      .sort((a, b) => (Number(b.subject === node.subject) - Number(a.subject === node.subject))
        || (Math.abs(a.grade - node.grade) - Math.abs(b.grade - node.grade))
        || (Number(this.courseIndex.has(b.id)) - Number(this.courseIndex.has(a.id)))
        || a.name.localeCompare(b.name, 'zh'))
      .slice(0, this.MAX_NEXT_PER_NODE);

    const result = [];
    for (const nextNode of ranked) {
      const nextId = nextNode.id;
      if (visited.has(nextId)) continue;
      // 共享 visited：同一节点在整棵树里只出现一次（叶子也在递归入口登记）
      result.push({
        ...this._pathCard(nextNode, 0),
        children: this._getNextSteps(nextId, depth - 1, visited)
      });
    }
    return result;
  }

  _parallelCard(otherNode, otherId) {
    return {
      id: otherNode.id,
      name: otherNode.name,
      grade: otherNode.grade,
      definition: otherNode.definition,
      hasCourseware: this.courseIndex.has(otherId),
      coursewareCount: (this.courseIndex.get(otherId) || []).length
    };
  }

  _getParallelNodes(nodeId) {
    const node = this.nodeIndex.get(nodeId);
    if (!node) return [];

    const exclude = new Set([nodeId]);
    (node.prerequisites || []).forEach(id => exclude.add(id));
    (node.nextSteps || []).forEach(id => exclude.add(id));

    const maxN = this.MAX_PARALLEL;
    const domainKey = `${node.subject || ''}::${node.domain || ''}`;

    // 1) 课标树显式 parallel / related_nodes
    const explicit = (node.relatedNodes || [])
      .filter(id => !exclude.has(id) && this.nodeIndex.has(id))
      .slice(0, maxN)
      .map(id => this._parallelCard(this.nodeIndex.get(id), id));
    if (explicit.length > 0) return explicit;

    const pick = (pool) => pool
      .filter(id => !exclude.has(id))
      .map(id => this.nodeIndex.get(id))
      .filter(Boolean);

    const domainNodes = this.domainMap.get(domainKey) || [];

    // 2) 同学科 + 同领域 + 同年级
    let candidates = pick(domainNodes).filter(o => o.grade === node.grade);

    // 3) 不足 2 个时，补充相邻年级（±1）同主题节点
    if (candidates.length < 2 && node.grade > 0) {
      const seen = new Set(candidates.map(c => c.id));
      domainNodes.forEach(otherId => {
        if (exclude.has(otherId) || seen.has(otherId)) return;
        const other = this.nodeIndex.get(otherId);
        if (!other || Math.abs(other.grade - node.grade) !== 1) return;
        candidates.push(other);
        seen.add(otherId);
      });
    }

    candidates.sort((a, b) => {
      const aScore = (this.courseIndex.has(a.id) ? 4 : 0) - Math.abs(a.grade - node.grade);
      const bScore = (this.courseIndex.has(b.id) ? 4 : 0) - Math.abs(b.grade - node.grade);
      if (bScore !== aScore) return bScore - aScore;
      return a.grade - b.grade || a.name.localeCompare(b.name, 'zh');
    });

    return candidates.slice(0, maxN).map(o => this._parallelCard(o, o.id));
  }

  _getCrossGradeInfo(prerequisites, currentNode, nextSteps) {
    const elementary = []; // 小学 1-6
    const middle = [];     // 初中 7-9
    const high = [];       // 高中 10-12

    const classify = (node) => {
      const g = node.grade;
      if (g >= 1 && g <= 6) elementary.push(node);
      else if (g >= 7 && g <= 9) middle.push(node);
      else if (g >= 10) high.push(node);
    };

    prerequisites.forEach(classify);
    classify(currentNode);

    const flattenNext = (nodes) => {
      nodes.forEach(n => {
        classify(n);
        if (n.children) flattenNext(n.children);
      });
    };
    flattenNext(nextSteps);

    const spans = (elementary.length > 0 ? 1 : 0) + (middle.length > 0 ? 1 : 0) + (high.length > 0 ? 1 : 0);

    return {
      elementary,
      middle,
      high,
      crossesGrades: spans >= 2,
      spanCount: spans
    };
  }

  _countNextSteps(nodes) {
    let count = 0;
    nodes.forEach(n => {
      count++;
      if (n.children) count += this._countNextSteps(n.children);
    });
    return count;
  }

  // ─── 公共API ──────────────────────────────────

  /**
   * 获取知识点学习路径（从缓存，即时返回）
   */
  getLearningPath(nodeId) {
    return this.pathCache.get(nodeId) || null;
  }

  /**
   * 获取节点信息
   */
  getNode(nodeId) {
    return this.nodeIndex.get(nodeId) || null;
  }

  /**
   * 获取学科所有节点
   */
  getSubjectNodes(subject) {
    const ids = this.subjectMap.get(subject) || [];
    return ids.map(id => this.nodeIndex.get(id)).filter(Boolean);
  }

  /**
   * 搜索节点
   */
  searchNodes(query) {
    const q = query.toLowerCase();
    const results = [];
    this.nodeIndex.forEach((node, id) => {
      if (node.name.toLowerCase().includes(q) ||
          id.toLowerCase().includes(q) ||
          (node.definition && node.definition.toLowerCase().includes(q))) {
        results.push(node);
      }
    });
    return results;
  }

  // ─── 渲染 ─────────────────────────────────────

  renderPathVisualization(nodeId, containerId) {
    const path = this.getLearningPath(nodeId);
    const container = document.getElementById(containerId);
    if (!container) return;

    if (!path) {
      container.innerHTML = `
        <div class="empty-state">
          <div class="icon">⚠️</div>
          <h2>未找到知识点</h2>
          <p>节点 "${nodeId}" 不在知识图谱中</p>
        </div>`;
      return;
    }

    const subjectNames = {
      math: '📐 数学', biology: '🧬 生物', physics: '⚡ 物理',
      chemistry: '🧪 化学', geography: '🌍 地理', history: '🏛️ 历史',
      chinese: '📖 语文', english: '🔤 英语', 'info-tech': '💻 信息技术',
      science: '🔬 科学', politics: '⚖️ 道法', psychology: '💚 心理',
    };

    const gradeLabel = (g) => {
      if (!g || g === 0) return '通识';
      if (g <= 6) return `小学${g}年级`;
      if (g <= 9) return `初中${g - 6}年级`;
      return `高中${g - 9}年级`;
    };

    const role = String(window.TeachAnyPathRole || document.body?.dataset?.role || '').replace(/^role-/, '')
      || (document.body?.classList?.contains('role-student') ? 'student'
        : document.body?.classList?.contains('role-parent') ? 'parent'
        : document.body?.classList?.contains('role-teacher') ? 'teacher' : '');
    const simple = role === 'student' || role === 'parent';
    const isParent = role === 'parent';

    const hasHubCourse = (node) => !!(window.TeachAnyHub
      && typeof window.TeachAnyHub.getAllCoursesForNode === 'function'
      && window.TeachAnyHub.getAllCoursesForNode(node.id).length > 0);

    const coursewareBadge = (node) => {
      if (node.hasCourseware || node.coursewareCount > 0 || hasHubCourse(node)) {
        return `<span class="badge badge-green">${simple ? '有练习' : `📖 ${node.coursewareCount || '有'}课件`}</span>`;
      }
      return `<span class="badge badge-gray">${simple ? '暂无练习' : '暂无课件'}</span>`;
    };

    const renderNodeCard = (node, clickable = true) => {
      const cls = clickable ? 'path-node clickable' : 'path-node';
      return `
        <div class="${cls}" data-node-id="${node.id}" title="${node.definition || node.name}">
          <div class="node-grade-tag">${gradeLabel(node.grade)}</div>
          <div class="node-name">${node.name}</div>
          ${coursewareBadge(node)}
        </div>`;
    };

    const c = path.current;
    this._lastRendered = { nodeId, containerId };
    const hubCourses = (window.TeachAnyHub && typeof window.TeachAnyHub.getAllCoursesForNode === 'function')
      ? window.TeachAnyHub.getAllCoursesForNode(nodeId)
      : [];
    const cw = hubCourses.length > 0 ? hubCourses : (path.current.coursewares || []);
    const shortDef = (c.definition || '').replace(/\s+/g, ' ').trim();
    const simpleDef = shortDef.length > 90 ? shortDef.slice(0, 90) + '…' : shortDef;
    const firstCourse = cw[0];
    const firstCourseUrl = firstCourse
      ? (firstCourse.source_url || firstCourse.download_url || firstCourse.url || (firstCourse.path ? ('./' + firstCourse.path + '/index.html') : ''))
      : '';
    const nextFlat = [];
    const walkNext = (nodes, depth) => {
      (nodes || []).forEach((n) => {
        nextFlat.push(n);
        if (depth < 1 && n.children) walkNext(n.children, depth + 1);
      });
    };
    walkNext(path.nextSteps, 0);
    const nextSimple = nextFlat.slice(0, 3);
    const prereqSimple = (path.prerequisites || []).slice(0, 3);

    // 构建HTML
    let html = `<div class="learning-path-viz${simple ? ' simple-path' : ''}">`;

    if (simple) {
      const who = isParent ? '孩子' : '你';
      html += `
        <div class="simple-guide">
          <div class="simple-guide-card">
            <strong>${isParent ? '现在练这个' : '现在学这个'}</strong>
            <span>${c.name}${simpleDef ? ' —— ' + simpleDef : ''}</span>
            ${firstCourseUrl ? `<div><a class="simple-start-btn" href="${firstCourseUrl}" target="_blank" rel="noopener">开始学习课件</a></div>` : '<span style="display:block;margin-top:8px;opacity:.8">这个点暂时还没有互动课件，可以先看前后知识点。</span>'}
          </div>
          <div class="simple-guide-card">
            <strong>${isParent ? '建议先确认会不会' : '如果卡住了，先补这些'}</strong>
            <span>${prereqSimple.length
              ? prereqSimple.map((n) => n.name).join('、')
              : `${who}可以从这里直接开始，没有必须先学的内容。`}</span>
          </div>
          <div class="simple-guide-card">
            <strong>学完可以接着学</strong>
            <span>${nextSimple.length
              ? nextSimple.map((n) => n.name).join('、')
              : '先把当前这个点吃透就很好。'}</span>
          </div>
        </div>`;
    }

    // ===== 当前节点 =====
    html += `
      <div class="path-section current-section">
        <div class="section-header"><span class="section-icon">🎯</span> ${simple ? (isParent ? '当前内容' : '你选的知识点') : '当前知识点'}</div>
        <div class="current-node-card">
          <div class="current-info">
            <h2>${c.name}</h2>
            <div class="current-meta">
              <span>${subjectNames[c.subject] || c.subject}</span>
              <span>${gradeLabel(c.grade)}</span>
              ${simple ? '' : `<span>📂 ${c.domain}</span>`}
            </div>
            ${simple
              ? (simpleDef ? `<p class="current-def">${simpleDef}</p>` : '')
              : (c.definition ? `<p class="current-def">${c.definition}</p>` : '')}
            ${!simple && c.key_concepts && c.key_concepts.length > 0 ? `
              <div class="key-concepts">
                <strong>关键概念：</strong>
                ${c.key_concepts.map(k => `<span class="concept-tag">${k}</span>`).join('')}
              </div>
            ` : ''}
          </div>
          ${simple ? '' : `
          <div class="current-stats">
            <div class="stat-item"><span class="stat-val">${path.summary.prerequisiteCount}</span><span class="stat-lbl">近期前置</span></div>
            <div class="stat-item"><span class="stat-val">${path.summary.nextStepCount}</span><span class="stat-lbl">后续方向</span></div>
            <div class="stat-item"><span class="stat-val">${path.summary.parallelCount}</span><span class="stat-lbl">并列知识</span></div>
            <div class="stat-item"><span class="stat-val">${cw.length}</span><span class="stat-lbl">可用课件</span></div>
          </div>`}
        </div>
        ${(() => {
          const rawGp = c.graph_path || '';
          const treePath = rawGp ? (String(rawGp).startsWith('data/trees/') ? String(rawGp) : `data/trees/${rawGp}`) : '';
          if (window.TeachAnyHub && typeof window.TeachAnyHub.renderNodeCoursewareHtml === 'function') {
            return `<div class="courseware-list">${window.TeachAnyHub.renderNodeCoursewareHtml(nodeId, {
              nodeName: c.name,
              subject: c.subject || '',
              grade: c.grade || 0,
              treePath,
              theme: 'light',
              showMountButton: true,
              showEmptyHint: !simple,
            })}</div>`;
          }
          return cw.length > 0 ? `
          <div class="courseware-list">
            <div class="cw-title">${simple ? '可以打开的练习' : '📖 可用课件'}</div>
            ${cw.map(course => {
              const u = course.source_url || course.download_url || course.url || (course.path ? ('./' + course.path + '/index.html') : '');
              return u ? `
              <a href="${u}" class="cw-link" target="_blank" rel="noopener noreferrer">
                ${course.name || course.id}
                ${!simple && course.status === 'official' ? '<span class="badge badge-red">⭐ 官方</span>' : ''}
              </a>` : '';
            }).join('')}
          </div>
          ` : '';
        })()}
      </div>`;

    // ===== 增强层：必备/建议/错因（只读叠加，不改课标树）——学生/家长隐藏 =====
    if (!simple) {
      try {
        const neo = window.TeachAnyNodeEnrichment;
        const hints = neo && typeof neo.pathHintsHtml === 'function' ? neo.pathHintsHtml(nodeId) : '';
        if (hints) html += `<div class="neo-enrichment">${hints}</div>`;
      } catch (_) { /* ignore */ }
    }

    // ===== 前置知识（v2.1 分层，不再把 DAG 展平成假链）=====
    const layers = path.prerequisiteLayers || [];
    html += `
      <div class="path-section prereq-section">
        <div class="section-header"><span class="section-icon">📚</span> ${simple ? '建议先会的内容' : '前置知识（按依赖分层）'} <span class="count">${simple ? prereqSimple.length : path.summary.prerequisiteCount}${simple ? '' : ` / 共 ${path.summary.ancestorCount} 个祖先`}</span></div>`;

    if (layers.length > 0) {
      if (!simple) {
        html += `<p class="section-hint">第 1 层是图谱上直接声明的前置，越往上越基础；同一层是<b>并列依赖</b>，不是先后顺序。当前展示最近 ${path.summary.layerCount} 层、共 ${path.summary.prerequisiteCount} 个；完整祖先闭包 ${path.summary.ancestorCount} 个可展开查看。</p>`;
      }
      if (simple) {
        html += '<div class="prereq-chain">';
        prereqSimple.forEach((node) => { html += renderNodeCard(node); });
        html += '</div>';
      } else {
        html += '<div class="prereq-layers">';
        // 由远及近展示，让 ⬇ 指向当前知识点
        [...layers].reverse().forEach((layer) => {
          html += `<div class="prereq-layer">
            <div class="layer-label">第 ${layer.depth} 层前置 <span class="count">${layer.nodes.length}</span></div>
            <div class="layer-nodes">${layer.nodes.map(node => renderNodeCard(node)).join('')}</div>
            <div class="layer-arrow">⬇</div>
          </div>`;
        });
        html += `<div class="path-node current-marker"><div class="node-name">🎯 ${c.name}</div></div>`;
        html += '</div>';
      }
    } else {
      html += `<div class="empty-hint">${simple ? '这里没有必须先学的内容，可以直接开始。' : '💡 本学科最近 3 层没有前置依赖，可直接开始'}</div>`;
    }

    // 完整祖先闭包始终可展开（可能只有跨学科祖先，此时同样给入口）
    if (!simple) {
      const ancestorList = path.ancestors || [];
      if (ancestorList.length > path.summary.prerequisiteCount) {
        html += `<details class="ancestor-details">
          <summary>展开完整祖先闭包（${path.summary.ancestorCount} 个知识点，点击可跳转）</summary>
          <div class="ancestor-grid">${ancestorList.map(n =>
            `<span class="ancestor-node clickable" data-node-id="${n.id}" title="${n.definition || n.name}">${n.name}</span>`
          ).join('')}</div>
          ${ancestorList.length < path.summary.ancestorCount
            ? `<p class="section-hint">清单最多列出 ${this.MAX_ANCESTORS_LISTED} 个，其余仅计入统计。</p>` : ''}
        </details>`;
      }
    }
    html += '</div>';

    // ===== 跨学科依赖：单独成区，不并入本学科前置链 =====
    if (!simple && (path.crossSubjectPrerequisites || []).length > 0) {
      html += `
        <div class="path-section cross-subject-section">
          <div class="section-header"><span class="section-icon">🔗</span> 跨学科依赖 <span class="count">${path.summary.crossSubjectCount}</span></div>
          <p class="section-hint">图谱上确有依赖边，但来自其他学科；单独列出供参考，不参与上面的分层前置链，也不再向外穿透其他学科。</p>
          <div class="parallel-grid">
            ${path.crossSubjectPrerequisites.map(node => renderNodeCard(node)).join('')}
          </div>
        </div>`;
    }

    // ===== 后续方向 =====
    html += `
      <div class="path-section next-section">
        <div class="section-header"><span class="section-icon">🚀</span> ${simple ? '学完可以学' : '后续学习方向'} <span class="count">${simple ? nextSimple.length : path.summary.nextStepCount}</span></div>`;

    if (simple) {
      if (nextSimple.length > 0) {
        html += '<div class="prereq-chain">';
        nextSimple.forEach((node, i) => {
          html += renderNodeCard(node);
          if (i < nextSimple.length - 1) html += '<div class="chain-arrow">→</div>';
        });
        html += '</div>';
      } else {
        html += '<div class="empty-hint">先把当前这个点学扎实就很好。</div>';
      }
    } else if (path.nextSteps.length > 0) {
      html += '<p class="section-hint">后续树按学科与年级排序、全局去重，最多 2 层；同一知识点不会重复出现。</p>';
      html += '<div class="next-tree">';
      html += this._renderNextTree(path.nextSteps, 0, gradeLabel, coursewareBadge);
      html += '</div>';
    } else {
      html += '<div class="empty-hint">🏆 这是该领域的终极知识点，已到达知识链顶端</div>';
    }
    html += '</div>';

    // ===== 并列 / 跨学段：仅老师完整模式 =====
    if (!simple && path.parallel.length > 0) {
      html += `
        <div class="path-section parallel-section">
          <div class="section-header"><span class="section-icon">🔄</span> 并列知识点 <span class="count">${path.parallel.length}</span></div>
          <p class="section-hint">与当前知识点同学科、同主题、同年级，且非前序/后续依赖，最多展示 ${this.MAX_PARALLEL} 个可横向拓展的内容。</p>
          <div class="parallel-grid">
            ${path.parallel.map(node => renderNodeCard(node)).join('')}
          </div>
        </div>`;
    }

    if (!simple && path.crossGrade.crossesGrades) {
      html += `
        <div class="path-section cross-section">
          <div class="section-header"><span class="section-icon">🎓</span> 跨学段知识链 <span class="count">跨${path.crossGrade.spanCount}个学段</span></div>
          <div class="cross-grade-viz">
            ${path.crossGrade.elementary.length > 0 ? `
              <div class="grade-group">
                <div class="grade-label">🏫 小学</div>
                <div class="grade-nodes">${path.crossGrade.elementary.map(n =>
                  `<span class="grade-node" data-node-id="${n.id}" title="${n.definition || ''}">${n.name}</span>`
                ).join('<span class="mini-arrow">→</span>')}</div>
              </div>
              <div class="grade-connector">⬇</div>
            ` : ''}
            ${path.crossGrade.middle.length > 0 ? `
              <div class="grade-group">
                <div class="grade-label">📘 初中</div>
                <div class="grade-nodes">${path.crossGrade.middle.map(n =>
                  `<span class="grade-node" data-node-id="${n.id}" title="${n.definition || ''}">${n.name}</span>`
                ).join('<span class="mini-arrow">→</span>')}</div>
              </div>
              ${path.crossGrade.high.length > 0 ? '<div class="grade-connector">⬇</div>' : ''}
            ` : ''}
            ${path.crossGrade.high.length > 0 ? `
              <div class="grade-group">
                <div class="grade-label">🎓 高中</div>
                <div class="grade-nodes">${path.crossGrade.high.map(n =>
                  `<span class="grade-node" data-node-id="${n.id}" title="${n.definition || ''}">${n.name}</span>`
                ).join('<span class="mini-arrow">→</span>')}</div>
              </div>
            ` : ''}
          </div>
        </div>`;
    }

    html += '</div>';
    container.innerHTML = html;

    // 绑定点击事件：点击任意节点可跳转
    container.querySelectorAll('.clickable[data-node-id]').forEach(el => {
      el.style.cursor = 'pointer';
      el.addEventListener('click', () => {
        const id = el.dataset.nodeId;
        // 更新选择器
        const sel = document.getElementById('nodeSelect');
        if (sel) sel.value = id;
        // 更新URL
        history.pushState(null, '', `?node=${id}`);
        // 渲染新路径
        this.renderPathVisualization(id, containerId);
        // 滚动到顶部
        container.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });

    container.querySelectorAll('.grade-node[data-node-id]').forEach(el => {
      el.style.cursor = 'pointer';
      el.addEventListener('click', () => {
        const id = el.dataset.nodeId;
        const sel = document.getElementById('nodeSelect');
        if (sel) sel.value = id;
        history.pushState(null, '', `?node=${id}`);
        this.renderPathVisualization(id, containerId);
        container.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  }

  _renderNextTree(nodes, level, gradeLabel, coursewareBadge) {
    return nodes.map(node => {
      const indent = level * 24;
      const hasChildren = node.children && node.children.length > 0;
      return `
        <div class="next-node level-${level}" style="margin-left:${indent}px">
          <div class="next-node-card clickable" data-node-id="${node.id}" title="${node.definition || node.name}">
            <span class="tree-prefix">${level === 0 ? '├─' : '└─'}</span>
            <span class="node-grade-tag">${gradeLabel(node.grade)}</span>
            <span class="node-name">${node.name}</span>
            ${coursewareBadge(node)}
          </div>
          ${hasChildren ? this._renderNextTree(node.children, level + 1, gradeLabel, coursewareBadge) : ''}
        </div>`;
    }).join('');
  }
}

// ─── 全局实例 ────────────────────────────────────

window.TeachAnyLearningPath = new LearningPathSystem();

// 💗 评分或新挂载课件后实时刷新当前学习路径节点卡片
if (typeof window !== 'undefined') {
  const _refreshLpView = () => {
    const sys = window.TeachAnyLearningPath;
    if (sys && sys._lastRendered && sys.initialized) {
      sys.renderPathVisualization(sys._lastRendered.nodeId, sys._lastRendered.containerId);
    }
  };
  window.addEventListener('teachany:course-mounted', _refreshLpView);
  window.addEventListener('teachany:likes-updated', _refreshLpView);
}

// ─── 公共API ─────────────────────────────────────

window.TeachAnyLearningPath.api = {
  /** 显示知识点学习路径（即时，从缓存） */
  showPath: async (nodeId, containerId = 'learning-path-container') => {
    const sys = window.TeachAnyLearningPath;
    await sys.initialize();
    sys.renderPathVisualization(nodeId, containerId);
  },

  /** 获取路径数据（即时，从缓存） */
  getPath: async (nodeId) => {
    const sys = window.TeachAnyLearningPath;
    await sys.initialize();
    return sys.getLearningPath(nodeId);
  },

  /** 获取跨学段路径 */
  getCrossGradePath: async (nodeId) => {
    const sys = window.TeachAnyLearningPath;
    await sys.initialize();
    const path = sys.getLearningPath(nodeId);
    return path ? path.crossGrade : null;
  },

  /** 搜索知识点 */
  searchNodes: async (query) => {
    const sys = window.TeachAnyLearningPath;
    await sys.initialize();
    return sys.searchNodes(query);
  },

  /** 获取全局统计 */
  getStats: async () => {
    const sys = window.TeachAnyLearningPath;
    await sys.initialize();
    return {
      totalNodes: sys.nodeIndex.size,
      coursewareCoverage: sys.courseIndex.size,
      cachedPaths: sys.pathCache.size,
      subjects: Array.from(sys.subjectMap.keys()),
      grades: Array.from(sys.gradeMap.keys()).sort((a, b) => a - b),
      rawStats: sys.stats
    };
  }
};

console.log('[TeachAny] 学习路径系统 v2.1（图谱分层版）已加载');
