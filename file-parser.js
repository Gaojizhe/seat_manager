// ============================================================
//  文件解析模块（纯代码解析 + LLM 识别字段）
//  原则：LLM 只看 ≤5 行样本，整表由代码读取
// ============================================================

// ==================================================================
//  全局学生数据存储
// ==================================================================
const StudentStore = {
  /** @type {Array<{index:number, name:string, grade:string, class:string, gender:string, studentId:string}>} */
  students: [],

  /**
   * 动态集合（由 LLM 识别后创建）
   * 格式: { "集合名": [studentIndex, ...] }
   * 或     { "集合名": [[studentIndexA, studentIndexB], ...] }   // 配对型
   */
  collections: {},

  /** 学生信息字段名 → 内部字段 的映射记录 */
  fieldMapping: {},

  // ========== 关系数据存储（用于计算关联度） ==========
  /** 社团成员关系: { studentIndex: [clubName, ...] } */
  clubMemberships: {},

  /** 处分记录分组: { offenseType/记录标识: [studentIndex, ...] } */
  disciplineGroups: {},

  /** 老师指出的高关联度组: [[studentIndex, studentIndex, ...], ...] */
  teacherCorrelationGroups: [],

  reset() {
    this.students = [];
    this.collections = {};
    this.fieldMapping = {};
    this.clubMemberships = {};
    this.disciplineGroups = {};
    this.teacherCorrelationGroups = [];
  },

  /** 获取学生总数 */
  get count() { return this.students.length; },

  /** 通过学号查找学生索引（去空白/大小写不敏感） */
  findByStudentId(sid) {
    const target = this._normalizeText(sid);
    if (!target) return -1;
    return this.students.findIndex(s => this._normalizeText(s.studentId) === target);
  },

  /**
   * 文本归一化：去首尾空白、全角→半角、去掉所有空白、转小写
   * 用于姓名/学号/班级的模糊匹配
   */
  _normalizeText(str) {
    return String(str ?? '')
      .trim()
      // 全角空格(\\u3000)与全角标点/字母/数字(\\uFF01-\\uFF5E) → 半角
      .replace(/[\u3000\uFF01-\uFF5E]/g, (ch) => {
        if (ch === '\u3000') return ' ';
        return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
      })
      // 去掉所有空白（含姓名中间的空格）
      .replace(/\s+/g, '')
      .toLowerCase();
  },

  /**
   * 通过姓名查找学生索引（增强模糊匹配）
   * 匹配策略：
   *   1) 归一化后精确匹配（处理姓名带空格、全角字符、大小写差异）
   *   2) 包含匹配（处理 LLM 截断姓名、附加称谓等），仅当候选唯一时返回
   */
  findByName(name) {
    const target = this._normalizeText(name);
    if (!target) return -1;

    // 1) 归一化后精确匹配
    const exact = this.students.findIndex(s => this._normalizeText(s.name) === target);
    if (exact >= 0) return exact;

    // 2) 包含匹配——候选不唯一时返回 -1，避免误判
    let hit = -1;
    let hitCount = 0;
    for (let i = 0; i < this.students.length; i++) {
      const sn = this._normalizeText(this.students[i].name);
      if (!sn) continue;
      if (sn.includes(target) || target.includes(sn)) {
        hit = i;
        hitCount++;
        if (hitCount > 1) return -1;
      }
    }
    return hitCount === 1 ? hit : -1;
  },

  /** 添加社团成员 */
  addClubMembership(studentIndex, clubName) {
    if (!this.clubMemberships[studentIndex]) {
      this.clubMemberships[studentIndex] = [];
    }
    if (!this.clubMemberships[studentIndex].includes(clubName)) {
      this.clubMemberships[studentIndex].push(clubName);
    }
  },

  /** 添加处分记录 */
  addDisciplineRecord(groupKey, studentIndices) {
    if (!this.disciplineGroups[groupKey]) {
      this.disciplineGroups[groupKey] = [];
    }
    for (const idx of studentIndices) {
      if (idx >= 0 && idx < this.students.length) {
        this.disciplineGroups[groupKey].push(idx);
      }
    }
    this.disciplineGroups[groupKey] = [...new Set(this.disciplineGroups[groupKey])];
  },

  /** 添加老师关联组 */
  addTeacherCorrelationGroup(studentIndices) {
    const valid = studentIndices.filter(idx => idx >= 0 && idx < this.students.length);
    if (valid.length >= 2) {
      this.teacherCorrelationGroups.push([...new Set(valid)]);
    }
  },

  // ==================================================================
  // ★ 核心：基于关系数据计算关联度矩阵（替代随机生成）
  // ==================================================================
  /**
   * 计算学生关联度矩阵
   *
   * 规则：
   *   同班 +50
   *   同社团 +30（可叠加多个社团）
   *   共同处分/老师指出关联 → 直接设为 100
   *
   *   二级关联度（两轮）：
   *     Round 1: ≥50 边建图 → Adamic-Adar 加权共同邻居 → Jaccard 相似度 → ×5
   *     Round 2: 保留原边，加入 30-50 边 → 重新计算 AA + Jaccard → ×5
   *
   *   最终得分 = 基础分 + 二级关联度 + 扰动(-2~2)，截断到 [0, 100]
   */
  computeAssociationMatrix() {
    const N = this.students.length;
    if (N === 0) return [];

    // ---- Step 1: 初始化基础矩阵 ----
    const matrix = Array.from({ length: N }, () => Array(N).fill(0));

    // 1a: 同班 +50
    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        const ci = (this.students[i].class || '').trim();
        const cj = (this.students[j].class || '').trim();
        if (ci && cj && ci === cj) {
          matrix[i][j] += 50;
          matrix[j][i] += 50;
        }
      }
    }

    // 1b: 同社团 +30（可叠加）
    for (let i = 0; i < N; i++) {
      const clubsI = this.clubMemberships[i] || [];
      if (clubsI.length === 0) continue;
      for (let j = i + 1; j < N; j++) {
        const clubsJ = this.clubMemberships[j] || [];
        const commonClubs = clubsI.filter(c => clubsJ.includes(c));
        if (commonClubs.length > 0) {
          matrix[i][j] += 30 * commonClubs.length;
          matrix[j][i] += 30 * commonClubs.length;
        }
      }
    }

    // 1c: 共同处分/老师关联 → 直接 100
    const overrideTo100 = new Set();
    for (const [, members] of Object.entries(this.disciplineGroups)) {
      for (let a = 0; a < members.length; a++) {
        for (let b = a + 1; b < members.length; b++) {
          const key = Math.min(members[a], members[b]) + '_' + Math.max(members[a], members[b]);
          overrideTo100.add(key);
        }
      }
    }
    for (const group of this.teacherCorrelationGroups) {
      for (let a = 0; a < group.length; a++) {
        for (let b = a + 1; b < group.length; b++) {
          const key = Math.min(group[a], group[b]) + '_' + Math.max(group[a], group[b]);
          overrideTo100.add(key);
        }
      }
    }
    for (const keyStr of overrideTo100) {
      const [a, b] = keyStr.split('_').map(Number);
      matrix[a][b] = 100;
      matrix[b][a] = 100;
    }

    // 1d: 截断基础分到 [0, 100]
    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        matrix[i][j] = Math.min(100, Math.max(0, matrix[i][j]));
        matrix[j][i] = matrix[i][j];
      }
    }

    // ---- 工具函数 ----
    const buildGraph = (threshold, includeAbove = true) => {
      // 返回邻接表 { nodeIndex: [neighborIndex, ...] }
      const graph = {};
      for (let i = 0; i < N; i++) graph[i] = [];
      for (let i = 0; i < N; i++) {
        for (let j = i + 1; j < N; j++) {
          const cond = includeAbove ? (matrix[i][j] >= threshold) : (matrix[i][j] >= threshold);
          if (cond) {
            graph[i].push(j);
            graph[j].push(i);
          }
        }
      }
      return graph;
    };

    // 计算每个节点的「专属权重」：连接越少 → 权重越大
    // deg=2（只连接目标对）→ 10;  deg=20+ → 1
    const computeExclusiveWeights = (graph) => {
      const weights = {};
      for (let i = 0; i < N; i++) {
        const deg = (graph[i] || []).length;
        weights[i] = Math.max(1, Math.round(20 / Math.max(1, deg)));
      }
      return weights;
    };

    // 加权 AA 得分：Σ commonNeighbors 的专属权重
    const computeAA = (i, j, graph, exclusiveWeights) => {
      const ni = graph[i] || [];
      const nj = graph[j] || [];
      const setJ = new Set(nj.filter(n => n !== i)); // 排除直接边
      let total = 0;
      for (const w of ni) {
        if (w === j) continue; // 排除直接边
        if (setJ.has(w)) {
          total += (exclusiveWeights[w] || 1);
        }
      }
      return total;
    };

    // 加权 Jaccard = AA(i,j) / (Σ weight of all unique neighbors of i ∪ j)
    const computeWeightedJaccard = (i, j, graph, exclusiveWeights, aaScore) => {
      if (aaScore === 0) return 0;
      const ni = (graph[i] || []).filter(n => n !== j);
      const nj = (graph[j] || []).filter(n => n !== i);
      const unionSet = new Set([...ni, ...nj]);
      let unionWeight = 0;
      for (const w of unionSet) {
        unionWeight += (exclusiveWeights[w] || 1);
      }
      return unionWeight > 0 ? aaScore / unionWeight : 0;
    };

    // ---- Step 2: 二级关联度矩阵（初始为 0） ----
    const secondaryScore = Array.from({ length: N }, () => Array(N).fill(0));

    // ---- Round 1: ≥50 边建图 ----
    const graph1 = buildGraph(50);
    const weights1 = computeExclusiveWeights(graph1);

    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        const aa = computeAA(i, j, graph1, weights1);
        const wj = computeWeightedJaccard(i, j, graph1, weights1, aa);
        secondaryScore[i][j] += wj * 5;
        secondaryScore[j][i] += wj * 5;
      }
    }

    // ---- Round 2: 保留原边 + 加入 30-50 边 ----
    const graph2 = buildGraph(30);
    const weights2 = computeExclusiveWeights(graph2);

    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        const aa = computeAA(i, j, graph2, weights2);
        const wj = computeWeightedJaccard(i, j, graph2, weights2, aa);
        secondaryScore[i][j] += wj * 5;
        secondaryScore[j][i] += wj * 5;
      }
    }

    // ---- Step 3: 最终得分 = 基础分 + 二级关联度 + 扰动(-2~2) ----
    // 使用确定性伪随机（基于学生索引对，保证同一对学生每次算出的扰动一致）
    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        // 确定性扰动: 用 (i*N+j) 做简单 hash，生成 -2~2 的伪随机值
        const seed = (i * N + j) * 2654435761 >>> 0; // Knuth multiplicative hash
        const perturbation = ((seed % 5) - 2); // -2, -1, 0, 1, 2
        let final = matrix[i][j] + secondaryScore[i][j] + perturbation;
        final = Math.max(0, Math.min(100, Math.round(final)));
        matrix[i][j] = final;
        matrix[j][i] = final;
      }
    }

    return matrix;
  },

  /** 旧的随机方法保留（降级方案） */
  buildAssocMatrix(weights = {}) {
    return this.computeAssociationMatrix();
  },

  /** 导出学生信息摘要 */
  summary() {
    const lines = [];
    lines.push(`**学生信息总览**\n`);
    lines.push(`- 学生总数: **${this.students.length}**`);
    lines.push(`- 字段: ${Object.values(this.fieldMapping).join('、') || '(无)'}`);
    if (Object.keys(this.collections).length > 0) {
      lines.push(`- 已建集合: **${Object.keys(this.collections).join('、')}**`);
    }
    // 关系数据概览
    const clubCount = Object.keys(this.clubMemberships).length;
    const disciplineCount = Object.keys(this.disciplineGroups).length;
    const teacherGroupCount = this.teacherCorrelationGroups.length;
    if (clubCount > 0 || disciplineCount > 0 || teacherGroupCount > 0) {
      lines.push(`- 关系数据: ${clubCount}人有社团、${disciplineCount}条处分记录、${teacherGroupCount}组老师关联`);
    }
    return lines.join('\n');
  },
};

// ==================================================================
//  表格解析（纯代码，不用 LLM）
// ==================================================================

/**
 * 解析上传的 Excel/CSV 文件
 * @param {File} file
 * @returns {Promise<{headers:string[], rows:string[][], rawData:object[], sheetName:string}>}
 */
async function parseTableFile(file) {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array' });
  const sheetName = workbook.SheetNames[0];
  const sheet = workbook.Sheets[sheetName];

  // 转为 JSON（不跳过空行，保留原始行列）
  const rawData = XLSX.utils.sheet_to_json(sheet, { defval: '' });

  // 同时获取 headers
  const headers = rawData.length > 0 ? Object.keys(rawData[0]) : [];

  // 提取所有行数据
  const rows = rawData.map(row => headers.map(h => String(row[h] ?? '').trim()));

  return { headers, rows, rawData, sheetName };
}

/**
 * 从完整解析结果中构建 LLM 样本（≤5 行）
 * @param {{headers:string[], rows:string[][]}} parsed
 * @returns {{headers:string[], samples:string[][], totalRows:number}}
 */
function buildLLMSample(parsed) {
  const { headers, rows } = parsed;

  // 智能跳过头行：如果第一行看起来像表头说明或空行，跳到真正的数据行
  let dataStart = 0;
  for (let i = 0; i < Math.min(3, rows.length); i++) {
    const nonEmpty = rows[i].filter(c => c !== '').length;
    const containsHeaderLike = rows[i].some(c =>
      c.includes('序号') || c.includes('姓名') || c.includes('学号') || c.includes('编号')
    );
    // 如果该行大部分非空且不是明显的表头，则认为是数据
    if (nonEmpty > headers.length * 0.3 && !containsHeaderLike) {
      dataStart = i;
      break;
    }
    // 如果该行明显是重复表头，跳过
    if (containsHeaderLike) {
      dataStart = i + 1;
    }
  }

  // 取最多 5 行样本
  const sampleRows = rows.slice(dataStart, dataStart + 5);

  return {
    headers,
    samples: sampleRows,
    totalRows: rows.length - dataStart,
    dataStart,
  };
}

// ==================================================================
//  LLM 字段识别（通过 API）
// ==================================================================

const FILE_PARSE_SYSTEM_PROMPT = `你是表格字段识别助手。你会收到一个表格的**表头**和最多5行**样本数据**。

你需要识别每个列的含义，并输出 JSON。

### 可识别的标准字段（学生基础信息）：
- name: 学生姓名
- grade: 年级
- class: 班级
- gender: 性别
- studentId: 学号

### 动态集合字段：
如果某一列的值不映射到以上5个标准字段，判断它是否定义了一个"集合"。
- **二值型集合**：列只有"是/否"、"有/无"等二值，集合名为列标题本身（如"体育生"）
- **值型集合**：列有多个不同的值（如"篮球社"、"学生会"），每个值成为一个子集合，集合名格式为"列标题-值"（如"社团-篮球社"）
- **配对型集合**：如果两列配对出现（如"早恋对象"列且值是其他学生姓名），标注为配对集合

### 输出格式：
\`\`\`json
{
  "mapping": {
    "表头列名A": "name",
    "表头列名B": "grade",
    "表头列名C": "collection:集合名",
    "表头列名D": "ignore"
  },
  "notes": "简短说明"
}
\`\`\`

规则：
- mapping 的 key 必须与输入的表头列名完全一致
- value 可以是: "name", "grade", "class", "gender", "studentId", "collection:集合名", "ignore"
- 无法确定含义的列标记为 "ignore"
- 如果表格行标题在第一列（如每行第一列是姓名），也请正确映射
- 只输出 JSON，不要额外解释`;

/**
 * 调用 LLM 识别表字段
 * @param {{headers:string[], samples:string[][]}} sample
 * @returns {Promise<{mapping:Object, notes:string}>}
 */
async function recognizeFieldsWithLLM(sample) {
  const { headers, samples } = sample;

  // 构建给 LLM 看的文本
  let tableText = '**表头：**\n';
  tableText += headers.map((h, i) => `  列${i + 1}: "${h}"`).join('\n');
  tableText += '\n\n**样本数据（前 ' + samples.length + ' 行）：**\n';

  for (let ri = 0; ri < samples.length; ri++) {
    tableText += `第${ri + 1}行: `;
    tableText += samples[ri].map((c, ci) => `[${headers[ci]}]=${c || '(空)'}`).join(' | ');
    tableText += '\n';
  }

  const messages = [
    { role: 'system', content: FILE_PARSE_SYSTEM_PROMPT },
    { role: 'user', content: tableText },
  ];

  const reply = await qwenClient.chat(messages);

  // 提取 JSON
  let mapping = {};
  let notes = '';

  const jsonMatch = reply.match(/```json\s*([\s\S]*?)\s*```/);
  const jsonStr = jsonMatch ? jsonMatch[1] : reply;

  try {
    const parsed = JSON.parse(jsonStr);
    mapping = parsed.mapping || {};
    notes = parsed.notes || '';
  } catch (e) {
    // 尝试宽松匹配
    const objMatch = jsonStr.match(/\{[\s\S]*"mapping"[\s\S]*\}/);
    if (objMatch) {
      try {
        const parsed = JSON.parse(objMatch[0]);
        mapping = parsed.mapping || {};
        notes = parsed.notes || '';
      } catch (e2) {
        console.error('无法解析 LLM 字段识别结果:', e2);
      }
    }
  }

  return { mapping, notes };
}

// ==================================================================
//  应用字段映射，存储到 StudentStore
// ==================================================================

/**
 * 将 LLM 返回的映射应用到完整表格数据
 * @param {{headers:string[], rows:string[][]}} parsed 完整解析结果
 * @param {{mapping:Object}} fieldResult LLM 识别结果
 * @param {number} dataStart 数据起始行
 */
function applyFieldMapping(parsed, fieldResult, dataStart = 0) {
  const { headers, rows } = parsed;
  const { mapping } = fieldResult;

  StudentStore.reset();

  // 建立列索引 → 映射 的查找表
  const colMap = {}; // { colIndex: { type, collectionName } }
  for (const [headerName, fieldType] of Object.entries(mapping)) {
    const colIdx = headers.indexOf(headerName);
    if (colIdx === -1) continue;

    if (fieldType === 'ignore') continue;

    if (fieldType.startsWith('collection:')) {
      colMap[colIdx] = { type: 'collection', collectionName: fieldType.slice('collection:'.length) };
    } else {
      colMap[colIdx] = { type: fieldType }; // name, grade, class, gender, studentId
    }
  }

  StudentStore.fieldMapping = {};

  // 遍历所有数据行
  for (let ri = dataStart; ri < rows.length; ri++) {
    const row = rows[ri];
    if (row.every(c => c === '')) continue; // 跳过全空行

    const student = { index: StudentStore.students.length, name: '', grade: '', class: '', gender: '', studentId: '' };

    for (const [colIdxStr, mapInfo] of Object.entries(colMap)) {
      const colIdx = parseInt(colIdxStr);
      const value = row[colIdx] || '';

      switch (mapInfo.type) {
        case 'name':
          student.name = value;
          StudentStore.fieldMapping['name'] = headers[colIdx];
          break;
        case 'grade':
          student.grade = value;
          StudentStore.fieldMapping['grade'] = headers[colIdx];
          break;
        case 'class':
          student.class = value;
          StudentStore.fieldMapping['class'] = headers[colIdx];
          break;
        case 'gender':
          student.gender = value;
          StudentStore.fieldMapping['gender'] = headers[colIdx];
          break;
        case 'studentId':
          student.studentId = value;
          StudentStore.fieldMapping['studentId'] = headers[colIdx];
          break;
        case 'collection': {
          const cName = mapInfo.collectionName;
          if (!StudentStore.collections[cName]) {
            StudentStore.collections[cName] = [];
          }
          // 判断是否二值：是/有/1 → 加入集合
          const v = value.toLowerCase();
          if (v === '是' || v === 'yes' || v === '有' || v === '1' || v === 'true' || v === 'y') {
            StudentStore.collections[cName].push(student.index);
          }
          // 多值型：每个非空值创建一个子集合
          else if (v !== '' && v !== '否' && v !== 'no' && v !== '无' && v !== '0' && v !== 'false' && v !== 'n') {
            const subName = `${cName}-${value}`;
            if (!StudentStore.collections[subName]) {
              StudentStore.collections[subName] = [];
            }
            StudentStore.collections[subName].push(student.index);
            // 同时加入父集合
            StudentStore.collections[cName].push(student.index);
          }
          break;
        }
      }
    }

    // 如果没识别到 name，用行首或索引
    if (!student.name && row.length > 0) {
      student.name = row[0] || `学生${student.index + 1}`;
    }
    if (!student.studentId) {
      student.studentId = `AUTO${String(student.index + 1).padStart(4, '0')}`;
    }

    StudentStore.students.push(student);
  }

  // 去重集合
  for (const key of Object.keys(StudentStore.collections)) {
    StudentStore.collections[key] = [...new Set(StudentStore.collections[key])];
  }

  // ============================================================
  // ★ 自动创建性别集合 & 班级集合
  //   导入学生表后，根据实际数据自动建集合，LLM 无需追问
  // ============================================================

  // --- 性别集合 ---
  if (StudentStore.fieldMapping['gender']) {
    for (const s of StudentStore.students) {
      const g = (s.gender || '').trim();
      if (!g) continue;
      const lower = g.toLowerCase();
      if (lower === '男' || lower === '男生' || lower === 'male' || lower === 'm') {
        if (!StudentStore.collections['男生集合']) StudentStore.collections['男生集合'] = [];
        StudentStore.collections['男生集合'].push(s.index);
      } else if (lower === '女' || lower === '女生' || lower === 'female' || lower === 'f') {
        if (!StudentStore.collections['女生集合']) StudentStore.collections['女生集合'] = [];
        StudentStore.collections['女生集合'].push(s.index);
      }
    }
    // 去重性别集合
    for (const k of ['男生集合', '女生集合']) {
      if (StudentStore.collections[k]) {
        StudentStore.collections[k] = [...new Set(StudentStore.collections[k])];
      }
    }
  }

  // --- 班级集合 ---
  if (StudentStore.fieldMapping['class']) {
    for (const s of StudentStore.students) {
      const cls = (s.class || '').trim();
      if (!cls) continue;
      const collName = `${cls}集合`;
      if (!StudentStore.collections[collName]) StudentStore.collections[collName] = [];
      StudentStore.collections[collName].push(s.index);
    }
    // 去重班级集合
    for (const key of Object.keys(StudentStore.collections)) {
      if (key.endsWith('集合') && key !== '男生集合' && key !== '女生集合') {
        StudentStore.collections[key] = [...new Set(StudentStore.collections[key])];
      }
    }
  }

  // 清理空集合
  for (const key of Object.keys(StudentStore.collections)) {
    if (StudentStore.collections[key].length === 0) {
      delete StudentStore.collections[key];
    }
  }

  return StudentStore;
}

// ==================================================================
//  完整解析流程入口
// ==================================================================

/**
 * 解析并识别上传的表格文件
 * @param {File} file
 * @param {Function} onStatus - 状态回调 (msg) => void
 * @returns {Promise<{success:boolean, message:string, studentCount:number, collections:string[]}>}
 */
async function parseAndRecognizeFile(file, onStatus) {
  onStatus?.('📄 正在用代码解析表格...');

  // 1. 代码解析整表
  const parsed = await parseTableFile(file);

  onStatus?.(`✅ 解析完成：${parsed.headers.length} 列，${parsed.rows.length} 行（含表头）`);

  // 2. 构建 LLM 样本（≤5 行）
  const sample = buildLLMSample(parsed);

  onStatus?.(`🔍 提取样本给 AI 识别（${sample.samples.length} 行样本，共 ${sample.totalRows} 行数据）...`);

  // 3. LLM 识别字段
  let fieldResult;
  try {
    fieldResult = await recognizeFieldsWithLLM(sample);
  } catch (err) {
    return { success: false, message: `AI 识别失败: ${err.message}`, studentCount: 0, collections: [] };
  }

  onStatus?.(`🧠 AI 识别完成：${Object.keys(fieldResult.mapping).filter(k => fieldResult.mapping[k] !== 'ignore').length} 个字段已映射`);

  // 4. 应用映射，存储全量数据
  applyFieldMapping(parsed, fieldResult, sample.dataStart);

  const collectionNames = Object.keys(StudentStore.collections);

  if (StudentStore.students.length === 0) {
    return { success: false, message: '未能从表格中提取到学生数据，请检查表格格式', studentCount: 0, collections: [] };
  }

  return {
    success: true,
    message: `成功导入 ${StudentStore.students.length} 名学生`,
    studentCount: StudentStore.students.length,
    collections: collectionNames,
    notes: fieldResult.notes,
  };
}

// ==================================================================
//  关系表格解析（社团表 / 处分记录 / 老师关联）
// ==================================================================

const RELATIONSHIP_TABLE_PROMPT = `你是表格识别助手。你会收到一个表的文件名、表头和样本数据。
用户已经导入了学生基本信息表。这张新表描述的是学生之间的**关系信息**。

请识别这个表的类型和关键列。

### 可识别的表类型：
1. **club**（社团表）：包含学生姓名 和 社团/组织名称，一个学生可能在多个社团。
   - 另一种常见情况：表格只有一列"姓名"或"学号"，但**文件名**中包含了社团名称（如"篮球社.xlsx"）。这种情况下，club 列的值应从文件名中提取（去掉日期戳等后缀）。
2. **discipline**（处分/违纪表）：包含学生姓名 和 处分描述/类型。如果同一处分记录涉及多名学生（如同一作弊案），这些学生之间的关联度应该是最高的
3. **teacher_correlation**（老师关联表）：老师明确指出了某些学生关联度大。包含至少两个学生的姓名（可能在同一行或不同行），也可能有评分
4. **unknown**：无法识别，可能与学生关系无关

### 字段映射
你需要将列映射到以下角色：
- **name**: 学生姓名（club/discipline/teacher_correlation 都需要）
- **club**: 社团/组织名称（club 表）。如果表格没有显式的社团列，从文件名推断（如"篮球社"文件 → club名="篮球社"）
- **offense**: 处分描述/类型（discipline 表）
- **offenseGroup**: 处分分组标识——同一违纪事件的唯一标识（discipline 表。如果表中有"事件编号"或"处分文号"，用那个；否则用相同的"offense"值分组。极其重要：同一次作弊被处分的多名学生必须有相同的 offenseGroup）
- **studentA / studentB**: 老师关联表中的两个学生（teacher_correlation 表）
- **score**: 关联度评分（teacher_correlation 表，可选）
- **ignore**: 忽略

### 特殊字段：inferredClub
如果表格只有学生姓名列而没有显式的社团名称列，但文件名明显包含社团名称，请在 mapping 中额外加一个键：
- **__inferredClub__**: 从文件名推断出的社团名称（字符串）

### 输出格式：
\`\`\`json
{
  "tableType": "club" | "discipline" | "teacher_correlation" | "unknown",
  "mapping": {
    "列名A": "name",
    "列名B": "club",
    ...
  },
  "notes": "简短说明"
}
\`\`\`

规则：
- mapping 的 key 必须与输入的表头列名完全一致（__inferredClub__ 是特殊键）
- 如果同一列的值既可能是社团名又可能是其他，优先根据上下文判断
- 处分表：必须同时映射 name 和 offenseGroup 字段
- 纯姓名列表 + 文件名含社团名 → 识别为 club 类型，用 __inferredClub__ 传递社团名
- 只输出 JSON，不要额外解释`;

/**
 * 调用 LLM 识别关系表类型和字段
 * @param {{headers:string[], samples:string[][]}} sample
 * @param {string} [fileName] 可选的文件名，帮助 LLM 推断纯姓名列表的社团归属
 */
async function recognizeRelationshipTableType(sample, fileName = '') {
  const { headers, samples } = sample;

  let tableText = '';
  if (fileName) {
    tableText += `**文件名：** ${fileName}\n\n`;
  }
  tableText += '**表头：**\n';
  tableText += headers.map((h, i) => `  列${i + 1}: "${h}"`).join('\n');
  tableText += '\n\n**样本数据（前 ' + samples.length + ' 行）：**\n';

  for (let ri = 0; ri < samples.length; ri++) {
    tableText += `第${ri + 1}行: `;
    tableText += samples[ri].map((c, ci) => `[${headers[ci]}]=${c || '(空)'}`).join(' | ');
    tableText += '\n';
  }

  const messages = [
    { role: 'system', content: RELATIONSHIP_TABLE_PROMPT },
    { role: 'user', content: tableText },
  ];

  const reply = await qwenClient.chat(messages);

  let tableType = 'unknown';
  let mapping = {};
  let notes = '';

  const jsonMatch = reply.match(/```json\s*([\s\S]*?)\s*```/);
  const jsonStr = jsonMatch ? jsonMatch[1] : reply;

  try {
    const parsed = JSON.parse(jsonStr);
    tableType = parsed.tableType || 'unknown';
    mapping = parsed.mapping || {};
    notes = parsed.notes || '';
  } catch (e) {
    const objMatch = jsonStr.match(/\{[\s\S]*"tableType"[\s\S]*\}/);
    if (objMatch) {
      try {
        const parsed = JSON.parse(objMatch[0]);
        tableType = parsed.tableType || 'unknown';
        mapping = parsed.mapping || {};
        notes = parsed.notes || '';
      } catch (e2) {
        console.error('无法解析 LLM 关系表识别结果:', e2);
      }
    }
  }

  return { tableType, mapping, notes };
}

/**
 * 将 LLM 识别的关系表映射应用到数据，存储到 StudentStore
 */
function applyRelationshipMapping(parsed, llmResult, dataStart = 0) {
  const { headers, rows } = parsed;
  const { tableType, mapping } = llmResult;

  // 建立列索引 → 角色 的查找表
  const colRole = {};
  for (const [headerName, role] of Object.entries(mapping)) {
    const colIdx = headers.indexOf(headerName);
    if (colIdx === -1 || role === 'ignore') continue;
    colRole[colIdx] = role;
  }

  const nameCols = Object.entries(colRole).filter(([_, r]) => r === 'name').map(([c]) => parseInt(c));

  switch (tableType) {
    case 'club': {
      // 找到 name 列和 club 列
      const nameCol = nameCols[0] ?? -1;
      const clubCol = Object.entries(colRole).find(([_, r]) => r === 'club');
      const clubColIdx = clubCol ? parseInt(clubCol[0]) : -1;

      // 支持 __inferredClub__：纯姓名列表文件从文件名推断社团名
      const inferredClub = mapping['__inferredClub__'] || '';

      if (nameCol >= 0) {
        for (let ri = dataStart; ri < rows.length; ri++) {
          const row = rows[ri];
          if (row.every(c => c === '')) continue;
          const rawName = (row[nameCol] || '').trim();
          if (!rawName) continue;
          const studentIdx = StudentStore.findByName(rawName);
          if (studentIdx >= 0) {
            const clubName = clubColIdx >= 0
              ? (row[clubColIdx] || '').trim()
              : inferredClub || '未知社团';
            if (clubName) {
              StudentStore.addClubMembership(studentIdx, clubName);
            }
          }
        }
      }
      break;
    }

    case 'discipline': {
      // 找到 name 列和 offenseGroup 列
      const nameCol = nameCols[0] ?? -1;
      const groupColEntries = Object.entries(colRole).filter(([_, r]) => r === 'offenseGroup');
      const offenseColEntries = Object.entries(colRole).filter(([_, r]) => r === 'offense');

      // 分组：按 offenseGroup 值 → 收集学生名，不按行一对一
      const groupMap = {}; // { groupValue: [rawName, ...] }

      if (nameCol >= 0) {
        for (let ri = dataStart; ri < rows.length; ri++) {
          const row = rows[ri];
          if (row.every(c => c === '')) continue;
          const rawName = (row[nameCol] || '').trim();
          if (!rawName) continue;

          // 确定分组 key：优先 offenseGroup 列，其次 offense 列，最后整行 hash
          let groupKey = null;
          if (groupColEntries.length > 0) {
            const gCol = parseInt(groupColEntries[0][0]);
            groupKey = (row[gCol] || '').trim();
          } else if (offenseColEntries.length > 0) {
            const oCol = parseInt(offenseColEntries[0][0]);
            groupKey = (row[oCol] || '').trim();
          }
          if (!groupKey) groupKey = `处分记录_${ri}`;

          if (!groupMap[groupKey]) groupMap[groupKey] = [];
          groupMap[groupKey].push(rawName);
        }
      }

      // 将每组转为 studentIndex 并存储
      for (const [groupKey, rawNames] of Object.entries(groupMap)) {
        const indices = rawNames
          .map(n => StudentStore.findByName(n))
          .filter(idx => idx >= 0);
        if (indices.length >= 1) {
          // 即使用户只上传了一个人也要记录
          StudentStore.addDisciplineRecord(groupKey, indices);
        }
      }
      break;
    }

    case 'teacher_correlation': {
      // 方式1：pair 型（studentA + studentB 在同一行）
      const aCol = Object.entries(colRole).find(([_, r]) => r === 'studentA');
      const bCol = Object.entries(colRole).find(([_, r]) => r === 'studentB');
      const aColIdx = aCol ? parseInt(aCol[0]) : -1;
      const bColIdx = bCol ? parseInt(bCol[0]) : -1;

      if (aColIdx >= 0 && bColIdx >= 0) {
        for (let ri = dataStart; ri < rows.length; ri++) {
          const row = rows[ri];
          if (row.every(c => c === '')) continue;
          const nameA = (row[aColIdx] || '').trim();
          const nameB = (row[bColIdx] || '').trim();
          if (nameA && nameB) {
            const idxA = StudentStore.findByName(nameA);
            const idxB = StudentStore.findByName(nameB);
            if (idxA >= 0 || idxB >= 0) {
              StudentStore.addTeacherCorrelationGroup([idxA, idxB]);
            }
          }
        }
      } else {
        // 方式2：list 型（只有 name 列，同属一组）
        const nameCol = nameCols[0] ?? -1;
        if (nameCol >= 0) {
          const allNames = [];
          for (let ri = dataStart; ri < rows.length; ri++) {
            const row = rows[ri];
            if (row.every(c => c === '')) continue;
            const rawName = (row[nameCol] || '').trim();
            if (rawName) allNames.push(rawName);
          }
          const indices = allNames
            .map(n => StudentStore.findByName(n))
            .filter(idx => idx >= 0);
          if (indices.length >= 2) {
            StudentStore.addTeacherCorrelationGroup(indices);
          }
        }
      }
      break;
    }

    default:
      console.warn('无法识别的表类型:', tableType);
      break;
  }
}

/**
 * 解析并识别关系表格（社团/处分/老师关联）
 * @param {File} file
 * @param {Function} onStatus - 状态回调
 * @returns {Promise<{success:boolean, message:string, tableType:string}>}
 */
async function parseRelationshipFile(file, onStatus) {
  if (StudentStore.students.length === 0) {
    return { success: false, message: '请先导入学生基本信息表，再上传关系数据表', tableType: 'error' };
  }

  onStatus?.('📄 正在解析关系表格...');

  // 1. 代码解析整表
  const parsed = await parseTableFile(file);
  onStatus?.(`✅ 解析完成：${parsed.headers.length} 列，${parsed.rows.length} 行`);

  // 2. 构建 LLM 样本（≤5 行）
  const sample = buildLLMSample(parsed);
  onStatus?.(`🔍 提取样本给 AI 识别表格类型...`);

  // 3. LLM 识别表类型和字段（传入文件名帮助推断纯姓名列表的社团归属）
  let llmResult;
  try {
    llmResult = await recognizeRelationshipTableType(sample, file.name);
  } catch (err) {
    return { success: false, message: `AI 识别失败: ${err.message}`, tableType: 'error' };
  }

  onStatus?.(`🧠 AI 识别：表类型 = "${llmResult.tableType}"`);

  if (llmResult.tableType === 'unknown') {
    return { success: false, message: '无法识别该表格类型，请确认是社团表、处分记录或老师关联表', tableType: 'unknown' };
  }

  // 4. 应用映射，存储关系数据
  applyRelationshipMapping(parsed, llmResult, sample.dataStart);

  const clubCount = Object.keys(StudentStore.clubMemberships).length;
  const disciplineCount = Object.keys(StudentStore.disciplineGroups).length;
  const teacherGroupCount = StudentStore.teacherCorrelationGroups.length;

  const typeNames = {
    'club': '社团表',
    'discipline': '处分记录',
    'teacher_correlation': '老师关联表',
  };

  return {
    success: true,
    message: `成功导入${typeNames[llmResult.tableType] || llmResult.tableType}：${clubCount}人有社团、${disciplineCount}条处分、${teacherGroupCount}组老师关联`,
    tableType: llmResult.tableType,
    notes: llmResult.notes,
  };
}
