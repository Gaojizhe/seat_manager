// ============================================================
//  演示页面 + 可复用 SA-GA 优化引擎
//  支持任意 学生数/考场数/列数/排数 的动态多考场排座
// ============================================================

// ========== 演示页状态 ==========
let students = [];
let assocMatrix = null;
let roomSeatMaps = [];   // 多考场：每个元素是该考场的 rows×cols 座位表
let isOptimizing = false;
let cancelFlag = false;
let lastMethod = '';  // 'random' 或 'saga'，记录最后使用的排座方式
let lastRunRecord = null;  // 最近一次 SA-GA 运行记录数据 { gaRows, saRows }，供导出

// ========== 演示页 DOM ==========
const btnGenAssoc    = document.getElementById('btnGenAssoc');
const btnRunSaga     = document.getElementById('btnSagaSeat');
const btnRunRandom   = document.getElementById('btnRandomSeat');
const btnExportAssoc = document.getElementById('btnExportAssoc');
const btnExportSeat  = document.getElementById('btnExportSeat');
const btnExportRunRecords = document.getElementById('btnExportRunRecords');
const inputUniform  = document.getElementById('inputUniform');
const uniformValEl  = document.getElementById('uniformVal');
const inputMutationMode     = document.getElementById('inputMutationMode');
const inputMutationStrength = document.getElementById('inputMutationStrength');
const mutationStrengthValEl = document.getElementById('mutationStrengthVal');
const roomsContainer = document.getElementById('roomsContainer');
const overallAvgEl   = document.getElementById('overallAvg');
const minAvgEl       = document.getElementById('minAvg');
const maxAvgEl       = document.getElementById('maxAvg');
const demoStatus     = document.getElementById('demoStatus');

const inputNumStudents = document.getElementById('inputNumStudents');
const inputNumRooms    = document.getElementById('inputNumRooms');
const inputRows        = document.getElementById('inputRows');
const inputCols        = document.getElementById('inputCols');
const inputSASelect    = document.getElementById('inputSASelect');
const inputCrossType   = document.getElementById('inputCrossType');
const inputAlgoSelect  = document.getElementById('inputAlgoSelect');
const inputRoomStrategy = document.getElementById('inputRoomStrategy');
const inputGAGenerations = document.getElementById('inputGAGenerations');
const inputSASteps       = document.getElementById('inputSASteps');
const inputSACadence     = document.getElementById('inputSACadence');
const inputMetricSelect  = document.getElementById('inputMetricSelect');

// ========== 关联代价函数 f(x) ==========
// 将学生关联度 x∈[0,100] 映射为代价 f∈[0,1000]：
//   - f(0)=0、f(100)=1000、f(50)=100
//   - 单调递增且增速越来越快（凸/指数型）：
//     均值相近时，"出现高关联学生"的代价远大于"压低中等关联"，
//     即优化目标从"均值小"变为"高关联的学生尽量少"
//   - 解析式：f(x) = 12.5·(e^{kx} − 1)，其中 k = ln(9)/50 ≈ 0.0439
//     （由 f(50)=100 与 f(100)=1000 两个锚点解出）
const ASSOC_PEN_A = 12.5;
const ASSOC_PEN_K = Math.log(9) / 50;
const ASSOC_PEN_TABLE = (() => {
  const t = new Float64Array(101);
  for (let x = 0; x <= 100; x++) t[x] = ASSOC_PEN_A * (Math.exp(ASSOC_PEN_K * x) - 1);
  return t;
})();
/** 关联代价：整数关联度直接查表，非整数四舍五入到 [0,100] */
function assocPenalty(x) {
  const xi = Math.round(Math.max(0, Math.min(100, x)));
  return ASSOC_PEN_TABLE[xi];
}

// ========== 动态参数读取 ==========
/** 返回 { numStudents, numRooms, rows, cols }，参数非法时自动纠正 */
function getDemoConfig() {
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const numStudents = clamp(parseInt(inputNumStudents.value) || 40, 1, 2000);
  const numRooms    = clamp(parseInt(inputNumRooms.value) || 1, 1, 50);
  const rows        = clamp(parseInt(inputRows.value) || 8, 1, 30);
  const cols        = clamp(parseInt(inputCols.value) || 5, 1, 30);
  return { numStudents, numRooms, rows, cols };
}

/** 将学生总数均分到各考场，返回每考场学生数数组 */
function distributeStudents(numStudents, numRooms) {
  const sizes = Array(numRooms).fill(Math.floor(numStudents / numRooms));
  let remain = numStudents % numRooms;
  for (let i = 0; i < remain; i++) sizes[i]++;
  return sizes;
}

// ==================================================================
//                    演示页：初始化 & 工具
// ==================================================================

function initStudents(numStudents) {
  students = [];
  for (let i = 1; i <= numStudents; i++) {
    students.push(`考生${String(i).padStart(3, '0')}`);
  }
}

function generateAssociations() {
  if (isOptimizing) return;
  const { numStudents } = getDemoConfig();
  initStudents(numStudents);
  assocMatrix = Array.from({ length: numStudents }, () => Array(numStudents).fill(0));
  // ★ 均匀程度 u∈[0,100]：0=两极分化(值偏向0/100)，50=均匀随机(原行为)，100=高度均匀(值集中到50附近)
  // 使用对称幂变换 y=(t^p + 1-(1-t)^p)/2，p<1 呈 U 型两极化，p=1 均匀随机，p>1 集中到中间
  const u = Math.max(0, Math.min(100, +inputUniform.value || 50));
  const p = Math.pow(10, -1.1 + 2.2 * (u / 100));
  for (let i = 0; i < numStudents; i++) {
    for (let j = i + 1; j < numStudents; j++) {
      const t = Math.random();
      const y = (Math.pow(t, p) + 1 - Math.pow(1 - t, p)) / 2;
      const val = Math.round(y * 100);
      assocMatrix[i][j] = val;
      assocMatrix[j][i] = val;
    }
  }
  btnRunRandom.disabled = false;
  btnRunSaga.disabled = false;
  btnExportAssoc.disabled = false;
  roomSeatMaps = [];
  lastMethod = '';
  btnExportSeat.disabled = true;
  lastRunRecord = null;
  btnExportRunRecords.disabled = true;
  demoStatus.textContent = '';
  renderRooms();
  updateStats();
  showToast(`已生成 ${numStudents}×${numStudents} 关联度矩阵`);
}

function exportAssociations() {
  if (!assocMatrix) return showToast('请先生成关联度矩阵');
  const N = assocMatrix.length;
  const rows = [['', ...students].join(',')];
  for (let i = 0; i < N; i++) {
    rows.push([students[i], ...assocMatrix[i]].join(','));
  }
  downloadCSV(rows.join('\n'), `关联度矩阵_${N}人.csv`);
  showToast('关联度表已导出');
}

function exportSeating() {
  if (!roomSeatMaps.length || !assocMatrix) return showToast('请先运行排座');
  const rows = [['考场', '排', '列', '考生', '关联度均值'].join(',')];
  roomSeatMaps.forEach((map, ri) => {
    const rowsInRoom = map.length, colsInRoom = map[0].length;
    for (let r = 0; r < rowsInRoom; r++) {
      for (let c = 0; c < colsInRoom; c++) {
        const si = map[r][c];
        if (si === null) continue;
        const avg = calcNeighborAvg(ri, r, c);
        rows.push([
          `考场${ri + 1}`, `第${r + 1}排`, `第${c + 1}列`,
          students[si],
          avg !== null ? avg.toFixed(2) : '',
        ].join(','));
      }
    }
  });
  const stats = getAllAverages();
  if (stats) {
    rows.push('');
    rows.push(['总均值', '', '', '', stats.overallAvg.toFixed(2)].join(','));
    rows.push(['最低', '', '', '', stats.minAvg.toFixed(2)].join(','));
    rows.push(['最高', '', '', '', stats.maxAvg.toFixed(2)].join(','));
  }
  const methodName = lastMethod === 'random' ? '随机' : 'SAGA';
  const cfg = getDemoConfig();
  downloadCSV(rows.join('\n'), `座位安排_${methodName}_${cfg.numRooms}考场.csv`);
  showToast('座位表已导出');
}

// ==================================================================
//  演示页渲染
// ==================================================================

function getNeighborCoords(row, col, rows, cols) {
  const OFFSETS = [[-1,-1],[-1,0],[-1,1],[0,-1],[0,1],[1,-1],[1,0],[1,1]];
  return OFFSETS.map(([dr, dc]) => [row + dr, col + dc])
    .filter(([nr, nc]) => nr >= 0 && nr < rows && nc >= 0 && nc < cols);
}

/** 某考场的邻居均值（考场之间互不相邻，仅考场内计算） */
function calcNeighborAvg(roomIdx, row, col) {
  if (!roomSeatMaps.length || !assocMatrix) return null;
  const map = roomSeatMaps[roomIdx];
  if (!map) return null;
  const si = map[row][col];
  if (si === null || si === undefined) return null;
  const nbrs = getNeighborCoords(row, col, map.length, map[0].length);
  if (nbrs.length === 0) return 0;
  let sum = 0;
  for (const [nr, nc] of nbrs) {
    const sj = map[nr][nc];
    if (sj !== null) sum += assocMatrix[si][sj];
  }
  return sum / nbrs.length;
}

/** 汇总所有考场的邻居均值 */
function getAllAverages() {
  if (!roomSeatMaps.length || !assocMatrix) return null;
  const avgs = [];
  let min = Infinity, max = -Infinity;
  roomSeatMaps.forEach((map, ri) => {
    for (let r = 0; r < map.length; r++) {
      for (let c = 0; c < map[0].length; c++) {
        const a = calcNeighborAvg(ri, r, c);
        if (a !== null) { avgs.push(a); if (a < min) min = a; if (a > max) max = a; }
      }
    }
  });
  if (avgs.length === 0) return null;
  return {
    overallAvg: avgs.reduce((s, v) => s + v, 0) / avgs.length,
    minAvg: min,
    maxAvg: max,
    allAvgs: avgs,
  };
}

/** 单个考场的均值（用于考场标题） */
function getRoomAvg(roomIdx) {
  const map = roomSeatMaps[roomIdx];
  if (!map) return null;
  let sum = 0, count = 0;
  for (let r = 0; r < map.length; r++) {
    for (let c = 0; c < map[0].length; c++) {
      const a = calcNeighborAvg(roomIdx, r, c);
      if (a !== null) { sum += a; count++; }
    }
  }
  return count > 0 ? sum / count : null;
}

// 全局固定色阶：关联度/邻居均值 一律 0–100，保证两种排座方式下相同值=相同颜色
function getHeatColor(score) {
  // 绿(低关联，好) → 黄 → 红(高关联，差)
  const ratio = Math.max(0, Math.min(1, score / 100));
  return { bg: `hsl(${120 - ratio * 120}, 70%, ${40 + ratio * 15}%)` };
}

/** 渲染多考场网格：每个考场一个区块，含标题、网格和该考场均值 */
function renderRooms() {
  roomsContainer.innerHTML = '';

  const cfg = getDemoConfig();
  const roomCount = roomSeatMaps.length || cfg.numRooms;

  for (let ri = 0; ri < roomCount; ri++) {
    const map = roomSeatMaps[ri] || null;
    const actualRows = map ? map.length : cfg.rows;
    const actualCols = map ? map[0].length : cfg.cols;

    const block = document.createElement('div');
    block.className = 'room-block';

    const roomAvg = getRoomAvg(ri);
    const header = document.createElement('div');
    header.className = 'room-header';
    header.innerHTML =
      `<span class="room-name">🏫 考场 ${ri + 1}</span>` +
      `<span class="room-meta">${actualRows}排 × ${actualCols}列` +
      (roomAvg !== null ? ` | 均值 <strong>${roomAvg.toFixed(2)}</strong>` : '') +
      `</span>`;
    block.appendChild(header);

    const grid = document.createElement('div');
    grid.className = 'grid-container';
    grid.style.gridTemplateColumns = `repeat(${actualCols}, minmax(56px, 1fr))`;
    grid.style.gridTemplateRows = `repeat(${actualRows}, minmax(48px, 1fr))`;

    for (let row = 0; row < actualRows; row++) {
      for (let col = 0; col < actualCols; col++) {
        const cell = document.createElement('div');
        cell.className = 'seat-cell';

        if (map && assocMatrix) {
          const studentIdx = map[row][col];
          if (studentIdx !== null && studentIdx !== undefined) {
            const name = students[studentIdx] || `S${studentIdx}`;
            const avg = calcNeighborAvg(ri, row, col);
            cell.dataset.avg = avg !== null ? avg.toFixed(1) : '--';
            cell.innerHTML = `<span class="seat-name">${name}</span><span class="seat-score">${avg !== null ? avg.toFixed(1) : '--'}</span>`;
            // 统一 0–100 色阶，随机排座和 SA-GA 排座下相同值颜色一致
            cell.style.background = getHeatColor(avg !== null ? avg : 0).bg;
          } else {
            cell.classList.add('empty');
            cell.innerHTML = '<span class="seat-score" style="color:var(--text-muted)">空</span>';
          }
        } else {
          cell.classList.add('empty');
          cell.innerHTML = '<span class="seat-score" style="color:var(--text-muted)">空</span>';
        }
        grid.appendChild(cell);
      }
    }
    block.appendChild(grid);
    roomsContainer.appendChild(block);
  }
}

function updateStats() {
  if (!roomSeatMaps.length || !assocMatrix) {
    overallAvgEl.textContent = '--'; minAvgEl.textContent = '--'; maxAvgEl.textContent = '--';
    return;
  }
  const stats = getAllAverages();
  if (stats) {
    overallAvgEl.textContent = stats.overallAvg.toFixed(2);
    minAvgEl.textContent = stats.minAvg.toFixed(2);
    maxAvgEl.textContent = stats.maxAvg.toFixed(2);
  }
}

// ==================================================================
//  可复用引擎：optimizeSeating（支持约束）
//  输入: { numStudents, cols, rows, assocMatrix, constraints?, onProgress? }
//  constraints = [{ type:'pinpoint/region/soft', students:[localIdx],
//                   pinpoint:{row,col}, region:{type,rowMin,rowMax,colMin,colMax} }]
// ==================================================================

async function optimizeSeating({ numStudents, cols, rows, assocMatrix, constraints, onProgress, options = {} }) {
  const N = numStudents;
  const OFFSETS = [[-1,-1],[-1,0],[-1,1],[0,-1],[0,1],[1,-1],[1,0],[1,1]];

  // ★ 算法选项（控制台可配置，默认保持原行为）
  // saWeighted: true=SA 选择位置时按关联度加权（高关联度更易被选），false=完全随机
  // crossType:  'auto'=根据初始关联度方差自适应(离散PMX/均匀OX)，'pmx'=仅PMX，'ox'=仅OX，'gax'=网格邻接继承交叉
  // algorithm:  'saga'=SA-GA（默认），'ga'=纯GA（无SA精炼），'sa'=纯SA（无GA进化）
  // metric:     'penalty'=关联函数口径（默认，f(x)∈0~1000，目标减少强关联对），
  //             'avg'=关联度均值口径（原始方式，0~100）
  // generations: GA 迭代次数；saSteps: 每次 SA 精炼的降温步数
  const saWeighted = options.saWeighted !== false;
  const crossMode  = options.crossType || 'auto';
  const algoMode   = options.algorithm || 'saga';
  const metricMode = options.metric || 'penalty';
  // ★ SA 执行节奏：'everyGen'=每代 GA 后轻量精炼（总 SA 步数摊薄到每代，平滑渐进）；
  //   'every10'=原有做法，每 10 代集中精炼一次完整 SA（阶梯式突跳）
  const saCadence = options.saCadence === 'every10' ? 'every10' : 'everyGen';
  // ★ 变异模式：'original'=原随机对换（mutationRate=0.05）；'regional'=区域感知强变异，
  //   强度由 mutationStrength(0~100) 滑块控制，高关联区域（关联度≥70 的邻居对多）变异更强
  const mutationMode        = options.mutationMode || 'original';
  const mutationStrengthPct = Math.max(0, Math.min(100, parseInt(options.mutationStrength) || 0));

  /** 按所选口径计算优劣基础项 */
  const metricOf = (fullInd) =>
    metricMode === 'avg' ? computeAssocAvg(fullInd) : computePenaltyAvg(fullInd);

  const cList = constraints || [];
  // ★ 属性检测（兼容 LLM type 字段变体）
  const pinpoints = cList.filter(c => c.pinpoint && typeof c.pinpoint.row === 'number');
  const regions   = cList.filter(c => {
    // ★ 只收集硬性区域约束，type='soft' 的由 softs 数组单独处理
    if (c.type === 'soft') return false;
    const hasReg = c.region && typeof c.region.type === 'string';
    const hasStud = c.students && c.students.length > 0;
    const isRegType = c.type === 'region' || (hasReg && !c.pinpoint);
    return isRegType && hasStud;
  });
  const softs     = cList.filter(c => c.type === 'soft' && c.region && c.students && c.students.length > 0);

  // ★ 动态约束解析
  const separations  = cList.filter(c => c.type === 'separation' && c.separation && c.separation.pairs && c.separation.pairs.length > 0);
  const aggregations = cList.filter(c => c.type === 'aggregation' && c.aggregation);
  const distributions = cList.filter(c => c.type === 'distribution' && c.distribution);

  // === 分离约束：构建快速检查结构 ===
  // sepConflict[a] = Set([b, ...]) — a 不能与 b 满足距离条件
  // sepDistance[a][b] = { manhattan, rowDiff, colDiff } 或 null
  const sepConflict = {};
  const sepDistance = {};
  const sepPairs = []; // [{ a, b, manhattan, rowDiff, colDiff }]
  for (const sc of separations) {
    const d = sc.separation.distance || {};
    for (const [a, b] of (sc.separation.pairs || [])) {
      if (a === b) continue;
      if (!sepConflict[a]) sepConflict[a] = new Set();
      if (!sepConflict[b]) sepConflict[b] = new Set();
      sepConflict[a].add(b);
      sepConflict[b].add(a);
      if (!sepDistance[a]) sepDistance[a] = {};
      if (!sepDistance[b]) sepDistance[b] = {};
      sepDistance[a][b] = d;
      sepDistance[b][a] = d;
      sepPairs.push({ a, b, manhattan: d.manhattan || 0, rowDiff: d.rowDiff || 0, colDiff: d.colDiff || 0 });
    }
  }
  const hasSep = sepPairs.length > 0;

  // === 聚合-相邻约束：构建捆绑对列表 ===
  const adjBundles = []; // [{ a, b }] — a 和 b 必须相邻
  for (const ac of aggregations) {
    if (ac.aggregation.mode !== 'adjacent') continue;
    for (const [a, b] of (ac.aggregation.bundles || [])) {
      if (a !== b) adjBundles.push({ a, b });
    }
  }
  const hasAdj = adjBundles.length > 0;

  // ============================================================
  //  预计算每个位置的邻居（完整空间）— 供所有函数使用
  // ============================================================
  const posNeighbors = [];
  for (let pos = 0; pos < N; pos++) {
    const r = Math.floor(pos / cols), c = pos % cols;
    const nbrs = [];
    for (const [dr, dc] of OFFSETS) {
      const nr = r + dr, nc = c + dc;
      if (nr >= 0 && nr < rows && nc >= 0 && nc < cols) nbrs.push(nr * cols + nc);
    }
    posNeighbors.push(nbrs);
  }

  // ============================================================
  //  数据分析：选交叉算子 — 提前定义供极端情况使用
  // ============================================================
  function analyze() {
    const vals = [];
    for (let i = 0; i < N; i++)
      for (let j = i + 1; j < N; j++)
        vals.push(assocMatrix[i][j]);
    const m = vals.reduce((s, v) => s + v, 0) / vals.length;
    const v = vals.reduce((s, v) => s + (v - m) ** 2, 0) / vals.length;
    const cv = m > 0 ? Math.sqrt(v) / m : 0;
    return { type: cv > 0.30 ? 'pmx' : 'ox', mean: +m.toFixed(2), cv: +cv.toFixed(3) };
  }

  // ============================================================
  //  Type 1 预处理：定点约束 → 建立减空间映射
  // ============================================================
  /** { localIndex: { row, col } } 定点学生 → 座位 */
  const fixedMap = {};
  const fixedStudentSet = new Set();
  const fixedPosSet = new Set(); // row*cols+col
  for (const pp of pinpoints) {
    for (const si of (pp.students || [])) {
      if (si >= 0 && si < N && pp.pinpoint) {
        const { row, col } = pp.pinpoint;
        if (row >= 0 && row < rows && col >= 0 && col < cols) {
          fixedMap[si] = { row, col };
          fixedStudentSet.add(si);
          fixedPosSet.add(row * cols + col);
        }
      }
    }
  }

  const fixedStudents = Object.keys(fixedMap).map(Number);
  const freeStudents = [];       // 参与优化的学生（原始索引）
  const freePositions = [];      // 参与优化的位置 { row, col }
  for (let i = 0; i < N; i++) {
    if (!fixedStudentSet.has(i)) freeStudents.push(i);
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (!fixedPosSet.has(r * cols + c)) freePositions.push({ row: r, col: c });
    }
  }

  const reducedN = freeStudents.length;  // 减空间大小

  // ★ 考场不满时（学生数 < 行×列）：位置多于学生，只保留前 reducedN 个位置，
  //   多余座位固定为空位（对"学生数=容量"的常规情况无影响）
  if (freePositions.length > reducedN) {
    freePositions.length = reducedN;
  }

  // 极端情况：所有学生都是定点 → 无需优化，直接返回
  if (reducedN === 0) {
    const fullInd = new Array(N).fill(null);
    for (const [si, pos] of Object.entries(fixedMap)) {
      const { row, col } = pos;
      fullInd[row * cols + col] = parseInt(si);
    }
    // 计算基础 fitness
    let totalF = 0, countF = 0;
    for (let p = 0; p < N; p++) {
      if (fullInd[p] === null || fullInd[p] === undefined) continue;
      const nbrs = posNeighbors[p]; let sum = 0, nc = 0;
      for (let k = 0; k < nbrs.length; k++) {
        const sj = fullInd[nbrs[k]];
        if (sj !== null && sj !== undefined) { sum += assocMatrix[fullInd[p]][sj]; nc++; }
      }
      if (nc > 0) { totalF += sum / nc; countF++; }
    }
    const f = countF > 0 ? totalF / countF : 0;
    const analysis = analyze();
    return { individual: fullInd, fitness: metricOf(fullInd), assocAvg: f, elapsed: 0, analysis };
  }

  // 减空间索引 → 原始学生索引
  const reducedToStudent = (ri) => freeStudents[ri];
  // 减空间位置索引 → {row, col}
  const reducedToPos = (ri) => freePositions[ri];
  // {row, col} → 是否在减空间中
  const posToReduced = {};
  for (let i = 0; i < freePositions.length; i++) {
    const { row, col } = freePositions[i];
    posToReduced[`${row},${col}`] = i;
  }

  // ============================================================
  //  Type 2 预处理：硬区域约束 → 分区结构（Partition）
  //
  //  分区设计：
  //    - 每个区域约束形成一个 Partition: { posIndices[], studentIndices[], label }
  //    - 剩余学生和位置形成 free Partition
  //    - 染色体内部的跨分区交换被禁止，只允许分区内交叉/变异/SA
  //    - 分区必须满足 |students| <= |positions|（否则部分学生无法放入）
  // ============================================================
  const partitions = []; // [{ posIndices: [reducedPosIdx], studentIndices: [reducedStudIdx], label }]
  const partitionedStudentSet = new Set();  // 已被分区覆盖的学生
  const partitionedPosSet = new Set();      // 已被分区覆盖的位置

  for (const reg of regions) {
    const { students: regStudents, region: regDef } = reg;

    // 判断是否为真子区域（非整考场）
    const rMin = regDef.rowMin !== undefined ? regDef.rowMin : 0;
    const rMax = regDef.rowMax !== undefined ? regDef.rowMax : rows - 1;
    const cMin = regDef.colMin !== undefined ? regDef.colMin : 0;
    const cMax = regDef.colMax !== undefined ? regDef.colMax : cols - 1;
    const isWholeRoom = (rMin === 0 && rMax === rows - 1 && cMin === 0 && cMax === cols - 1);

    if (isWholeRoom) {
      // 整考场约束 → 已由考场分配步骤保证，无需分区
      continue;
    }

    // 收集该区域在减空间中的合法位置
    const partitionPositions = [];
    for (let r = Math.max(0, rMin); r <= Math.min(rows - 1, rMax); r++) {
      for (let c = Math.max(0, cMin); c <= Math.min(cols - 1, cMax); c++) {
        if (fixedPosSet.has(r * cols + c)) continue;
        const rIdx = posToReduced[`${r},${c}`];
        if (rIdx !== undefined && !partitionedPosSet.has(rIdx)) {
          partitionPositions.push(rIdx);
        }
      }
    }

    if (partitionPositions.length === 0) continue;

    // 收集该区域在减空间中的学生
    const partitionStudents = [];
    for (const si of regStudents) {
      if (fixedStudentSet.has(si)) continue;
      const reducedIdx = freeStudents.indexOf(si);
      if (reducedIdx !== -1 && !partitionedStudentSet.has(reducedIdx)) {
        partitionStudents.push(reducedIdx);
      }
    }

    if (partitionStudents.length === 0) continue;

    // 容量检查 & 位置-学生对齐
    const availablePositions = partitionPositions.sort((a, b) => a - b);
    const constrainedStudents = partitionStudents.sort((a, b) => a - b);

    let finalPositions, finalStudents;
    if (constrainedStudents.length > availablePositions.length) {
      // 学生多 → 裁剪学生（无法全部放入）
      console.warn(`[分区] 区域"${reg.description || '未命名'}"学生(${constrainedStudents.length})超过位置(${availablePositions.length})，裁剪多余学生`);
      finalStudents = constrainedStudents.slice(0, availablePositions.length);
      finalPositions = availablePositions;
    } else if (constrainedStudents.length < availablePositions.length) {
      // 位置多 → 只取够用的位置，多余位置还给 free partition
      finalStudents = constrainedStudents;
      // 随机选取学生数量个位置（保留优化的多样性）
      const shuffled = [...availablePositions];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      finalPositions = shuffled.slice(0, constrainedStudents.length).sort((a, b) => a - b);
    } else {
      // 恰好相等
      finalStudents = constrainedStudents;
      finalPositions = availablePositions;
    }

    for (const s of finalStudents) partitionedStudentSet.add(s);
    for (const p of finalPositions) partitionedPosSet.add(p);

    partitions.push({
      posIndices: finalPositions,
      studentIndices: finalStudents,
      label: reg.description || '硬区域',
    });
  }

  // 构建 free partition（未被任何区域覆盖的）
  const freePosIndices = [];
  const freeStudIndices = [];
  for (let i = 0; i < reducedN; i++) {
    if (!partitionedPosSet.has(i)) freePosIndices.push(i);
    if (!partitionedStudentSet.has(i)) freeStudIndices.push(i);
  }
  if (freePosIndices.length > 0) {
    partitions.push({
      posIndices: freePosIndices,
      studentIndices: freeStudIndices,
      label: '自由区域',
    });
  }

  // 构建快速查找
  const posToPartition = new Array(reducedN).fill(-1);
  const studToPartition = new Array(reducedN).fill(-1);
  for (let pi = 0; pi < partitions.length; pi++) {
    const part = partitions[pi];
    for (const pos of part.posIndices) posToPartition[pos] = pi;
    for (const s of part.studentIndices) studToPartition[s] = pi;
  }

  const hasPartitions = partitions.some(p => p.label !== '自由区域');

  // ============================================================
  //  ★ 约束冲突预检分析（优化Agent上报，无需LLM）
  //    类型1: 资源不足 — 需求 > 供给
  //    类型2: 约束冲突 — 两条硬约束无法同时满足
  // ============================================================
  const conflictsReport = {
    resourceInsufficiency: [],   // [{ type, description, demand, supply, deficit, constraintNature }]
    constraintConflicts: [],      // [{ type, description, detail, constraintNature }]
    runtimeViolations: {          // 运行时监控（轻量计数器）
      sepViolationSnapshots: [],  // [{ gen, count }]
      adjViolationSnapshots: [],
      worstSepGen: 0, worstSepCount: 0,
      worstAdjGen: 0, worstAdjCount: 0,
    },
    // 约束性质元数据（供总调度Agent分类处理）
    constraintMeta: {
      regionConstraints: [],      // [{ description, index, nature:'hard'|'soft' }]
      softRegionConstraints: [],  // 软性区域约束列表
    },
  };

  /** 预检：硬性区域约束的资源是否充足 */
  for (const reg of regions) {
    const { students: regStudents, region: regDef } = reg;
    if (!regStudents || !regStudents.length) continue;
    const rMin = Math.max(0, regDef.rowMin ?? 0);
    const rMax = Math.min(rows - 1, regDef.rowMax ?? rows - 1);
    const cMin = Math.max(0, regDef.colMin ?? 0);
    const cMax = Math.min(cols - 1, regDef.colMax ?? cols - 1);
    const totalPositions = (rMax - rMin + 1) * (cMax - cMin + 1);

    // 扣除已被定点占用的位置
    const occupiedInRegion = [];
    for (const [si, pos] of Object.entries(fixedMap)) {
      if (pos.row >= rMin && pos.row <= rMax && pos.col >= cMin && pos.col <= cMax) {
        occupiedInRegion.push(si);
      }
    }
    const availablePositions = totalPositions - occupiedInRegion.length;
    const demand = regStudents.length;

    if (demand > availablePositions) {
      conflictsReport.resourceInsufficiency.push({
        type: 'region_overflow',
        description: reg.description || `区域约束(${rMin+1}-${rMax+1}排,${cMin+1}-${cMax+1}列)`,
        demand,
        supply: availablePositions,
        deficit: demand - availablePositions,
        constraintNature: 'hard',
        detail: `${demand}名学生需要进入只有${availablePositions}个可用位置的区域（共${totalPositions}位，${occupiedInRegion.length}个被定点占用）`,
        regionBounds: { rMin, rMax, cMin, cMax, rows, cols },
      });
    }
    // 记录约束元数据（供总调度软放松用）
    conflictsReport.constraintMeta.regionConstraints.push({
      description: reg.description || `区域(${rMin+1}-${rMax+1}排,${cMin+1}-${cMax+1}列)`,
      nature: 'hard',
      bounds: { rMin, rMax, cMin, cMax, rows, cols },
      demand,
      supply: availablePositions,
      studentCount: regStudents.length,
    });
  }

  /** 预检：定点约束冲突（同一位置多个学生 / 同一学生多个目标） */
  {
    const posToStudents = {}; // "row,col" → [studentIndices...]
    const studentToTargets = {}; // studentIdx → [{row,col,desc}]
    for (const pp of pinpoints) {
      if (!pp.pinpoint) continue;
      const { row, col } = pp.pinpoint;
      const key = `${row},${col}`;
      if (!posToStudents[key]) posToStudents[key] = [];
      for (const si of (pp.students || [])) {
        posToStudents[key].push(si);
        if (!studentToTargets[si]) studentToTargets[si] = [];
        studentToTargets[si].push({ row, col, desc: pp.description });
      }
    }

    // 检查同一位置多个学生
    for (const [key, stus] of Object.entries(posToStudents)) {
      if (stus.length > 1) {
        const [r, c] = key.split(',').map(Number);
        conflictsReport.constraintConflicts.push({
          type: 'pinpoint_collision',
          constraintNature: 'hard',
          description: `定点冲突：${stus.length}名学生被指定到同一座位(${r+1}行${c+1}列)`,
          detail: `学生索引: [${stus.join(', ')}]，只有1人能占用该位置`,
          affectedStudents: [...stus],
        });
      }
    }

    // 检查同一学生多个定点目标
    for (const [si, targets] of Object.entries(studentToTargets)) {
      if (targets.length > 1) {
        const descs = targets.map(t => `${t.row+1}行${t.col+1}列`).join('、');
        conflictsReport.constraintConflicts.push({
          type: 'student_multi_pinpoint',
          constraintNature: 'hard',
          description: `定点冲突：学生${si}被指定到${targets.length}个不同位置`,
          detail: `目标: ${descs}，只能选其一`,
          affectedStudents: [parseInt(si)],
        });
      }
    }
  }

  /** 预检：分离约束 + 同一考场 → 必然冲突 */
  if (hasSep) {
    const conflictsInRoom = [];
    for (const { a, b } of sepPairs) {
      // 检查 a 和 b 是否都在定点/区域的约束下被强制在同一考场
      const aFixed = fixedStudentSet.has(a);
      const bFixed = fixedStudentSet.has(b);
      // 简化：如果两者都被强行约束在空间的同一区域，且距离需求无法满足
      let aPos = null, bPos = null;
      if (aFixed) aPos = fixedMap[a];
      if (bFixed) bPos = fixedMap[b];
      if (aPos && bPos) {
        const dist = Math.abs(aPos.row - bPos.row) + Math.abs(aPos.col - bPos.col);
        const sep = sepDistance[a]?.[b] || {};
        const required = sep.manhattan || sep.rowDiff || sep.colDiff || 0;
        if (required > 0 && dist < required) {
          conflictsInRoom.push({
            type: 'separation_vs_pinpoint',
            constraintNature: 'hard',
            description: `约束冲突：学生${a}和${b}必须分离≥${required}但同时被定点约束在不足距离的位置`,
            detail: `定点距离=${dist}，需求距离≥${required}`,
            affectedStudents: [a, b],
          });
        }
      }
    }
    for (const c of conflictsInRoom) conflictsReport.constraintConflicts.push(c);
  }

  // ============================================================
  //  Type 3 预处理：软约束 → 惩罚计算辅助
  // ============================================================
  const softStudentMap = {}; // { reducedIndex: { preferredPositions: [reducedPosIdx...] } }
  for (const sft of softs) {
    const { students: sftStudents, region: sftDef } = sft;
    const rMin = sftDef.rowMin !== undefined ? sftDef.rowMin : 0;
    const rMax = sftDef.rowMax !== undefined ? sftDef.rowMax : rows - 1;
    const cMin = sftDef.colMin !== undefined ? sftDef.colMin : 0;
    const cMax = sftDef.colMax !== undefined ? sftDef.colMax : cols - 1;

    const preferredRaw = [];
    for (let r = Math.max(0, rMin); r <= Math.min(rows - 1, rMax); r++) {
      for (let c = Math.max(0, cMin); c <= Math.min(cols - 1, cMax); c++) {
        preferredRaw.push({ row: r, col: c });
      }
    }
    const preferredReduced = preferredRaw
      .map(p => posToReduced[`${p.row},${p.col}`])
      .filter(idx => idx !== undefined);

    for (const si of sftStudents) {
      if (fixedStudentSet.has(si)) continue;
      const reducedIdx = freeStudents.indexOf(si);
      if (reducedIdx === -1) continue;
      if (!softStudentMap[reducedIdx]) softStudentMap[reducedIdx] = [];
      softStudentMap[reducedIdx] = preferredReduced.length > 0 ? preferredReduced : (softStudentMap[reducedIdx] || []);
    }

    // ★ 记录软性约束元数据（供总调度Agent尝试放松 + 后优化违规检查）
    const totalSoftPositions = (rMax - rMin + 1) * (cMax - cMin + 1);
    const availableSoftPositions = preferredReduced.length;
    conflictsReport.constraintMeta.softRegionConstraints.push({
      description: sft.description || `软性约束(${rMin+1}-${rMax+1}排,${cMin+1}-${cMax+1}列)`,
      nature: 'soft',
      bounds: { rMin, rMax, cMin, cMax, rows, cols },
      studentCount: sftStudents.length,
      totalPositions: totalSoftPositions,
      availablePositions: availableSoftPositions,
      studentIndices: [...sftStudents],  // ★ 保存学生索引供后检查
    });
  }

  // ============================================================
  //  分离约束：检查 full individual 中是否违反分离约束
  // ============================================================
  const _sepViolationsCache = new Map(); // key: indStr → violations[]

  /** 检查并返回所有违反分离约束的 (posA, posB, info) 列表 */
  function checkSeparationViolations(fullInd) {
    const key = fullInd.join(',');
    if (_sepViolationsCache.has(key)) return _sepViolationsCache.get(key);
    const violations = [];
    for (const { a, b, manhattan, rowDiff, colDiff } of sepPairs) {
      let posA = -1, posB = -1;
      for (let p = 0; p < N; p++) {
        if (fullInd[p] === a) posA = p;
        if (fullInd[p] === b) posB = p;
      }
      if (posA === -1 || posB === -1) continue;
      const rA = Math.floor(posA / cols), cA = posA % cols;
      const rB = Math.floor(posB / cols), cB = posB % cols;
      const dist = Math.abs(rA - rB) + Math.abs(cA - cB);
      if (manhattan > 0 && dist < manhattan) {
        violations.push({ posA, posB, a, b, reason: 'manhattan', required: manhattan, actual: dist });
      } else if (rowDiff > 0 && Math.abs(rA - rB) < rowDiff) {
        violations.push({ posA, posB, a, b, reason: 'rowDiff', required: rowDiff, actual: Math.abs(rA - rB) });
      } else if (colDiff > 0 && Math.abs(cA - cB) < colDiff) {
        violations.push({ posA, posB, a, b, reason: 'colDiff', required: colDiff, actual: Math.abs(cA - cB) });
      }
    }
    _sepViolationsCache.set(key, violations);
    return violations;
  }

  /** 尝试修复分离违规：将违规者之一与远处学生交换 */
  function repairSeparation(reducedInd, maxAttempts = 5) {
    if (!hasSep) return reducedInd;
    const fullInd = expandToFull(reducedInd);
    const violations = checkSeparationViolations(fullInd);
    if (violations.length === 0) return reducedInd;

    let ind = [...reducedInd];
    for (let attempt = 0; attempt < maxAttempts && violations.length > 0; attempt++) {
      const v = violations[0]; // 取第一个违规
      // 在减空间中找学生 a 或 b 所在位置与另一个远距离位置交换
      for (const fixTarget of [v.a, v.b]) {
        // 找到 fixTarget 在减空间中的位置
        let fixReducedPos = -1;
        for (let pi = 0; pi < reducedN; pi++) {
          if (reducedToStudent(ind[pi]) === fixTarget) { fixReducedPos = pi; break; }
        }
        if (fixReducedPos === -1) continue;

        // 找另一个不属于分离冲突对的位置
        const conflicts = sepConflict[fixTarget] || new Set();
        for (let pi2 = 0; pi2 < reducedN; pi2++) {
          if (pi2 === fixReducedPos) continue;
          const studentAtPi2 = reducedToStudent(ind[pi2]);
          if (conflicts.has(studentAtPi2)) continue;

          // 尝试交换
          const trial = [...ind];
          [trial[fixReducedPos], trial[pi2]] = [trial[pi2], trial[fixReducedPos]];
          const trialFull = expandToFull(trial);
          const newViolations = checkSeparationViolations(trialFull);
          if (newViolations.length < violations.length) {
            ind = trial;
            // 更新 violation 列表（清除缓存后重新检查）
            _sepViolationsCache.clear();
            break;
          }
        }
        break;
      }
      // 重新检查
      _sepViolationsCache.clear();
      const updatedFull = expandToFull(ind);
      const remaining = checkSeparationViolations(updatedFull);
      if (remaining.length >= violations.length) break; // 无法改善
      violations.length = 0;
      for (const r of remaining) violations.push(r);
    }
    return ind;
  }

  /** 修复聚合-相邻约束：确保捆绑对学生相邻 */
  function repairAdjacent(reducedInd) {
    if (!hasAdj) return reducedInd;
    let ind = [...reducedInd];
    const fixedStudentSet2 = new Set(Object.keys(fixedMap).map(Number));

    for (const { a, b } of adjBundles) {
      // 定点学生跳过
      if (fixedStudentSet2.has(a) || fixedStudentSet2.has(b)) continue;

      const full = expandToFull(ind);
      let posA = -1, posB = -1;
      for (let p = 0; p < N; p++) {
        if (full[p] === a) posA = p;
        if (full[p] === b) posB = p;
      }
      if (posA === -1 || posB === -1) continue;

      // 检查是否已相邻
      const rA = Math.floor(posA / cols), cA = posA % cols;
      const rB = Math.floor(posB / cols), cB = posB % cols;
      const dist = Math.abs(rA - rB) + Math.abs(cA - cB);
      if (dist <= 1) continue; // 已经相邻

      // 找一个与 a 相邻的自由位置来放 b
      const offsets = [[-1,0],[1,0],[0,-1],[0,1]];
      let bestSwap = -1;
      for (const [dr, dc] of offsets) {
        const nr = rA + dr, nc = cA + dc;
        if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
        const targetPos = nr * cols + nc;
        const studentAtTarget = full[targetPos];
        if (studentAtTarget === null || fixedStudentSet2.has(studentAtTarget)) continue;

        // 在减空间中找到 posB 对应的 reducedPos 和 targetPos 对应的 reducedPos
        let rpiB = -1, rpiTarget = -1;
        for (let pi = 0; pi < reducedN; pi++) {
          const { row, col } = reducedToPos(pi);
          if (row === rB && col === cB) rpiB = pi;
          if (row === nr && col === nc) rpiTarget = pi;
        }
        if (rpiB >= 0 && rpiTarget >= 0) {
          bestSwap = { rpiB, rpiTarget };
          break;
        }
      }

      if (bestSwap) {
        [ind[bestSwap.rpiB], ind[bestSwap.rpiTarget]] = [ind[bestSwap.rpiTarget], ind[bestSwap.rpiB]];
      }
    }
    return ind;
  }

  // ============================================================
  //  辅助：将减空间 individual 展开为完整座位表
  // ============================================================
  function expandToFull(reducedInd) {
    // reducedInd[reducedPosIdx] = reducedStudentIdx
    const fullInd = new Array(N).fill(null);
    for (let pi = 0; pi < reducedN; pi++) {
      const student = reducedToStudent(reducedInd[pi]);
      const { row, col } = reducedToPos(pi);
      fullInd[row * cols + col] = student;
    }
    // 填入定点学生
    for (const [si, pos] of Object.entries(fixedMap)) {
      const { row, col } = pos;
      fullInd[row * cols + col] = parseInt(si);
    }
    return fullInd;
  }

  // ============================================================
  //  fitness — 仅对减空间个体计算
  // ============================================================
  /**
   * ★ 纯关联度均值（0~100）：每个学生与其相邻座位的关联度均值
   *   不含任何约束罚分 —— 用于对外展示"关联度均值"与质量评分，
   *   保证与基线（随机排座模拟）处于同一口径，可公平比较
   */
  function computeAssocAvg(fullInd) {
    let total = 0;
    for (let pos = 0; pos < N; pos++) {
      const si = fullInd[pos];
      if (si === null || si === undefined) continue;
      const nbrs = posNeighbors[pos];
      let sum = 0, nCount = 0;
      for (let k = 0; k < nbrs.length; k++) {
        const sj = fullInd[nbrs[k]];
        // ★ 越界(undefined)也跳过，避免 NaN 污染求和
        if (sj !== null && sj !== undefined) { sum += assocMatrix[si][sj]; nCount++; }
      }
      if (nCount > 0) total += sum / nCount;
    }
    return N > 0 ? total / N : 0;
  }

  /**
   * ★ 关联代价均值（0~1000）：SA-GA 评判优劣的最终指标。
   *   （computeAssocAvg 为函数声明，此处前向调用依赖声明提升，正常可用）
   */
  function computePenaltyAvg(fullInd) {
    // ★ 口径：关联代价函数 f(x) 作用于"两个学生之间的关联度值"（两两层面）；
    //   学生的关联度 = 其与周围每个学生关联度代入 f(x) 后的均值；
    //   最终优劣 = 所有学生关联度的平均值。
    //   凸函数放大高关联对的代价 → 优化目标为"减少强关联对"。
    let total = 0;
    for (let pos = 0; pos < N; pos++) {
      const si = fullInd[pos];
      if (si === null || si === undefined) continue;
      const nbrs = posNeighbors[pos];
      let sum = 0, nCount = 0;
      for (let k = 0; k < nbrs.length; k++) {
        const sj = fullInd[nbrs[k]];
        if (sj !== null && sj !== undefined) { sum += assocPenalty(assocMatrix[si][sj]); nCount++; }
      }
      if (nCount > 0) total += sum / nCount;
    }
    return N > 0 ? total / N : 0;
  }

  // ★ 强关联统计：
  //   强关联簇 = 相邻座位学生对，其关联度 ≥ 70（每个无序对只计一次）
  //   强关联学生 = 其邻居关联度均值 ≥ 50 的学生
  const STRONG_PAIR = 70;
  const STRONG_STUDENT = 50;
  function countStrongMetrics(fullInd) {
    let clusters = 0, students = 0;
    for (let pos = 0; pos < N; pos++) {
      const si = fullInd[pos];
      if (si === null || si === undefined) continue;
      const r = Math.floor(pos / cols), c = pos % cols;
      const nbrs = posNeighbors[pos];
      let sum = 0, nCount = 0;
      for (let k = 0; k < nbrs.length; k++) {
        const sj = fullInd[nbrs[k]];
        if (sj !== null && sj !== undefined) { sum += assocMatrix[si][sj]; nCount++; }
      }
      if (nCount > 0 && sum / nCount >= STRONG_STUDENT) students++;
      // 无序对只统计一次：仅检查右、下、右下、左下四个"前进"方向
      for (const [dr, dc] of [[0,1],[1,0],[1,1],[1,-1]]) {
        const nr = r + dr, nc = c + dc;
        if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
        const sj = fullInd[nr * cols + nc];
        if (sj !== null && sj !== undefined && assocMatrix[si][sj] >= STRONG_PAIR) clusters++;
      }
    }
    return { clusters, students };
  }

  function fitnessFull(fullInd, softPenaltyWeight = 0) {
    // ★ 基础项：按所选口径计算（关联函数 0~1000 / 关联度均值 0~100）
    const baseFitness = metricOf(fullInd);

    let penalty = 0;

    // 软约束惩罚
    if (softPenaltyWeight > 0 && Object.keys(softStudentMap).length > 0) {
      let totalPenalty = 0;
      for (const [reducedStudIdx, prefs] of Object.entries(softStudentMap)) {
        const studentNum = parseInt(reducedStudIdx);
        const studentGlobalIdx = reducedToStudent(studentNum);
        let foundPos = -1;
        for (let p = 0; p < N; p++) {
          if (fullInd[p] === studentGlobalIdx) { foundPos = p; break; }
        }
        if (foundPos === -1) continue;

        const { row: sRow, col: sCol } = { row: Math.floor(foundPos / cols), col: foundPos % cols };

        let inPreferred = false;
        for (const prefIdx of prefs) {
          const pp = reducedToPos(prefIdx);
          if (pp.row === sRow && pp.col === sCol) { inPreferred = true; break; }
        }

        if (!inPreferred) {
          let minDist = Infinity;
          for (const prefIdx of prefs) {
            const pp = reducedToPos(prefIdx);
            const dist = Math.abs(pp.row - sRow) + Math.abs(pp.col - sCol);
            if (dist < minDist) minDist = dist;
          }
          if (minDist < Infinity) totalPenalty += minDist;
        }
      }
      penalty += softPenaltyWeight * totalPenalty;
    }

    // 分离约束惩罚：对违规施加高额罚分
    if (hasSep) {
      const violations = checkSeparationViolations(fullInd);
      penalty += violations.length * 50;
    }

    // 聚合-相邻约束惩罚
    if (hasAdj) {
      for (const { a, b } of adjBundles) {
        let posA = -1, posB = -1;
        for (let p = 0; p < N; p++) {
          if (fullInd[p] === a) posA = p;
          if (fullInd[p] === b) posB = p;
        }
        if (posA >= 0 && posB >= 0) {
          const rA = Math.floor(posA / cols), cA = posA % cols;
          const rB = Math.floor(posB / cols), cB = posB % cols;
          const dist = Math.abs(rA - rB) + Math.abs(cA - cB);
          if (dist > 1) {
            penalty += (dist - 1) * 40; // 不相邻罚分
          }
        }
      }
    }

    // 分布约束惩罚
    if (distributions.length > 0) {
      for (const dc of distributions) {
        const dist = dc.distribution;
        const distStudents = new Set(dc.students || []);
        if (distStudents.size === 0) continue;

        if (dist.mode === 'cap') {
          // 上限模式：统计本考场该类学生数，超过 maxPerRoom 则罚分
          const maxPerRoom = dist.maxPerRoom || Infinity;
          let count = 0;
          for (let p = 0; p < N; p++) {
            if (fullInd[p] !== null && distStudents.has(fullInd[p])) count++;
          }
          if (count > maxPerRoom) {
            penalty += (count - maxPerRoom) * 30;
          }
        } else if (dist.mode === 'even') {
          // 均匀模式：在本考场内尽量分散
          // 计算该类学生在考场中的位置标准差，标准差越大罚分越多
          const positions = [];
          for (let p = 0; p < N; p++) {
            if (fullInd[p] !== null && distStudents.has(fullInd[p])) {
              positions.push({ row: Math.floor(p / cols), col: p % cols });
            }
          }
          if (positions.length > 1) {
            // 计算位置分散度：相邻学生对的平均曼哈顿距离
            let totalDist = 0, pairCount = 0;
            for (let i = 0; i < positions.length; i++) {
              for (let j = i + 1; j < positions.length; j++) {
                totalDist += Math.abs(positions[i].row - positions[j].row) + Math.abs(positions[i].col - positions[j].col);
                pairCount++;
              }
            }
            const avgDist = pairCount > 0 ? totalDist / pairCount : 0;
            // 距离越小越聚集 → 罚分（我们希望均匀分布）
            // 期望距离约为 rows*cols 的一半
            const expectedDist = (rows + cols) / 2;
            if (avgDist < expectedDist) {
              penalty += (expectedDist - avgDist) * 2;
            }
          }
        }
      }
    }

    return baseFitness + penalty;
  }

  // 仅考虑关联度的 fitness（用于排名、tournament 选择）
  function fitnessBase(fullInd) {
    return fitnessFull(fullInd, 0);
  }

  // ============================================================
  //  分区感知的交叉/变异（在减空间上操作）
  //  核心原则：每个分区内部独立操作，禁止跨分区交换
  // ============================================================

  /** 对单个分区数组做 PMX（标准部分映射交叉） */
  function _pmxSub(a, b, studentPool) {
    const n = a.length;
    if (n <= 1) return [a, b];
    const cp1 = Math.floor(Math.random() * (n - 1));
    const cp2 = cp1 + 1 + Math.floor(Math.random() * (n - cp1 - 1));

    function child(p1, p2) {
      const ch = new Array(n);
      // 1. 复制 p1 的段到子代
      for (let i = cp1; i <= cp2; i++) ch[i] = p1[i];

      // 2. 构建段内映射：p2[i] → p1[i] (p2 中段内出现过的值→p1 对应位置的值)
      const map = {};
      for (let i = cp1; i <= cp2; i++) {
        if (p1[i] !== p2[i]) map[p2[i]] = p1[i];
      }

      // 3. 填充段外位置：从 p2 按顺序取，冲突时沿映射链追踪
      for (let i = 0; i < n; i++) {
        if (i >= cp1 && i <= cp2) continue;
        let val = p2[i];
        // 标准 PMX：val 已在段内出现 → 找到它在 p1 段中的位置 j，
        // 用 p2[j] 替代，反复直到找到不在段中的值
        let chain = 0;
        while (ch.indexOf(val) !== -1 && chain < n) {
          // 找到段内 ch 中 val 出现的位置
          let posInSegment = -1;
          for (let j = cp1; j <= cp2; j++) {
            if (ch[j] === val) { posInSegment = j; break; }
          }
          if (posInSegment === -1) break; // 不应发生
          val = p2[posInSegment]; // 用 p2 在对应位置的替代值继续
          chain++;
        }
        ch[i] = val;
      }
      return ch;
    }
    return [child(a, b), child(b, a)];
  }

  /** 对单个分区数组做 OX（标准顺序交叉） */
  function _oxSub(a, b) {
    const n = a.length;
    if (n <= 1) return [a, b];
    const cp1 = Math.floor(Math.random() * (n - 1));
    const cp2 = cp1 + 1 + Math.floor(Math.random() * (n - cp1 - 1));
    function child(p1, p2) {
      const ch = new Array(n); const used = new Set();
      for (let i = cp1; i <= cp2; i++) { ch[i] = p1[i]; used.add(p1[i]); }
      // 从 cp2+1 开始遍历 p2，只填非段内位置
      let idx = (cp2 + 1) % n;
      for (let i = 0; i < n; i++) {
        const val = p2[(cp2 + 1 + i) % n];
        if (!used.has(val)) {
          ch[idx] = val;
          used.add(val);
          // 推进 idx，跳过段内位置
          do { idx = (idx + 1) % n; } while (idx >= cp1 && idx <= cp2);
        }
      }
      return ch;
    }
    return [child(a, b), child(b, a)];
  }

  /** GAX（网格邻接继承交叉）辅助：分区内的网格邻接边（posIndices 子序位对），缓存到分区对象 */
  function getPartitionEdges(part) {
    if (part._gaxEdges) return part._gaxEdges;
    const idxOf = new Map(part.posIndices.map((pi, k) => [pi, k]));
    const edges = [];
    for (let k = 0; k < part.posIndices.length; k++) {
      const fp = freePositions[part.posIndices[k]];
      for (const [nr, nc] of getNeighborCoords(fp.row, fp.col, rows, cols)) {
        const nj = posToReduced[`${nr},${nc}`];
        if (nj === undefined) continue;
        const j = idxOf.get(nj);
        if (j !== undefined && j > k) edges.push([k, j]);
      }
    }
    part._gaxEdges = edges;
    return edges;
  }
  // GAX 代价：两个减空间学生基因在全局矩阵上的关联惩罚（越低越适合相邻）
  const gaxGeneCost = (a, b) => assocPenalty(assocMatrix[freeStudents[a]][freeStudents[b]]);

  /** 分区感知的全染色体交叉 */
  function partitionedCrossover(p1Chr, p2Chr, crossFnType) {
    const ch1 = new Array(reducedN);
    const ch2 = new Array(reducedN);
    const subFn = crossFnType === 'pmx' ? _pmxSub : _oxSub;

    for (const part of partitions) {
      const { posIndices, studentIndices } = part;
      const pn = posIndices.length;
      if (pn === 0) continue;

      // 提取两个父代在该分区的子数组
      const sub1 = posIndices.map(pi => p1Chr[pi]);
      const sub2 = posIndices.map(pi => p2Chr[pi]);

      // 分区内交叉
      let subC1, subC2;
      if (crossFnType === 'gax') {
        // GAX：按分区网格邻接贪心继承父代低代价邻接边，冲突时用未使用学生填充
        const edges = getPartitionEdges(part);
        subC1 = gaxBuildChild(sub1, sub2, edges, gaxGeneCost);
        subC2 = gaxBuildChild(sub2, sub1, edges, gaxGeneCost);
      } else {
        [subC1, subC2] = subFn(sub1, sub2, studentIndices);
      }

      // 写回
      for (let i = 0; i < pn; i++) {
        ch1[posIndices[i]] = subC1[i];
        ch2[posIndices[i]] = subC2[i];
      }
    }
    return [ch1, ch2];
  }

  function tournament(pop, fits, k = 3) {
    let bestI = -1, bestF = Infinity;
    for (let i = 0; i < k; i++) {
      const idx = Math.floor(Math.random() * pop.length);
      if (fits[idx] < bestF) { bestF = fits[idx]; bestI = idx; }
    }
    return [...pop[bestI]];
  }

  /** 分区感知的变异：在同一分区内执行多次随机互换 */
  function mutate(ind, swapRate = 0.02) {
    const ch = [...ind];
    // swapRate 是"被交换的位置占比"，确保至少交换1次
    const numSwaps = Math.max(1, Math.floor(reducedN * swapRate));
    if (!hasPartitions) {
      // 无分区 → 随机互换不重复位置对
      const used = new Set();
      for (let s = 0; s < numSwaps; s++) {
        let i = Math.floor(Math.random() * reducedN);
        let j = Math.floor(Math.random() * reducedN);
        let attempts = 0;
        while ((i === j || used.has(i) || used.has(j)) && attempts < 50) {
          i = Math.floor(Math.random() * reducedN);
          j = Math.floor(Math.random() * reducedN);
          attempts++;
        }
        if (i !== j) {
          used.add(i); used.add(j);
          [ch[i], ch[j]] = [ch[j], ch[i]];
        }
      }
      return ch;
    }
    // 有分区：每个分区内独立执行变异
    for (const part of partitions) {
      const { posIndices } = part;
      const pn = posIndices.length;
      if (pn <= 1) continue;
      const partSwaps = Math.max(1, Math.floor(pn * swapRate));
      const used = new Set();
      for (let s = 0; s < partSwaps; s++) {
        let i, j, attempts = 0;
        do {
          i = Math.floor(Math.random() * pn);
          j = Math.floor(Math.random() * pn);
          attempts++;
        } while ((i === j || used.has(i) || used.has(j)) && attempts < 50);
        if (i !== j) {
          used.add(i); used.add(j);
          const pi = posIndices[i], pj = posIndices[j];
          [ch[pi], ch[pj]] = [ch[pj], ch[pi]];
        }
      }
    }
    return ch;
  }

  // ============================================================
  //  ★ 区域感知强变异（变异模式 regional）：
  //  1) 变异强度由滑块控制：0~100 → 交换对数占分区规模的 2%~30%，
  //     强度直接体现为"被改变的数量"（40 人强度100 → 12 次对换 ≈ 24 个位置变动）
  //  2) 高关联区域变异更强：统计每个位置与其座位邻居中关联度≥70 的对数作为
  //     "压力"，按压力加权采样第一个交换位置 → 高关联学生多/成簇的区域被
  //     更大概率选中"拆散"；第二个交换位置完全随机（拆散后随机重排）
  //  3) 分区感知：有分区时每个分区内独立执行，与原变异保持一致
  // ============================================================
  function mutateRegional(ind) {
    const ch = [...ind];
    const frac = mutationStrengthPct / 100;   // 0~1
    const HIGH = 70;                          // 强关联阈值（与运行记录统计口径一致）

    // 每个减空间位置的局部高关联压力 = 该位置学生与其座位邻居关联度≥70 的数量
    // （学生成簇时压力自然叠加：簇内每人贡献 1~2，簇中心更高）
    const pressure = new Array(reducedN).fill(0);
    for (let li = 0; li < reducedN; li++) {
      const s = ch[li];
      if (s === undefined || s === null) continue;
      const gs = freeStudents[s];
      const fp = freePositions[li];
      if (!fp) continue;
      for (const npos of posNeighbors[fp.row * cols + fp.col]) {
        const nli = posToReduced[`${Math.floor(npos / cols)},${npos % cols}`];
        if (nli === undefined || nli === li) continue;   // 定点邻居（不在减空间）跳过
        const nb = ch[nli];
        if (nb === undefined || nb === null) continue;
        const gn = freeStudents[nb];
        if ((assocMatrix[gs] && assocMatrix[gs][gn]) >= HIGH) pressure[li]++;
      }
    }

    const applyPartition = (posIndices) => {
      const pn = posIndices.length;
      if (pn <= 1) return;
      // 交换次数由强度决定（保底 1 次，与原模式同量级下限）
      const numSwaps = Math.max(1, Math.round(pn * (0.02 + frac * 0.28)));
      // 压力加权采样：高关联区位置被选中概率 ≈ (1 + 3×pressure) 倍于普通位置
      const weights = posIndices.map(li => 1 + 3 * pressure[li]);
      const tw = weights.reduce((s, w) => s + w, 0);
      const used = new Set();
      for (let s = 0; s < numSwaps; s++) {
        // 第一个位置：按压力加权采样（高关联区被拆散的概率更大）
        let i = 0, attempts = 0;
        do {
          let r = Math.random() * tw;
          i = 0;
          for (let k = 0; k < pn; k++) { r -= weights[k]; if (r <= 0) { i = k; break; } }
          attempts++;
        } while (used.has(posIndices[i]) && attempts < 50);
        if (used.has(posIndices[i])) continue;
        used.add(posIndices[i]);
        // 第二个位置：完全随机（拆散后的随机部分）
        let j = Math.floor(Math.random() * pn);
        let a2 = 0;
        while ((posIndices[j] === posIndices[i] || used.has(posIndices[j])) && a2 < 50) {
          j = Math.floor(Math.random() * pn); a2++;
        }
        if (posIndices[j] === posIndices[i] || used.has(posIndices[j])) continue;
        used.add(posIndices[j]);
        const pi = posIndices[i], pj = posIndices[j];
        [ch[pi], ch[pj]] = [ch[pj], ch[pi]];
      }
    };

    if (!hasPartitions) {
      applyPartition(Array.from({ length: reducedN }, (_, i) => i));
    } else {
      for (const part of partitions) applyPartition(part.posIndices);
    }
    return ch;
  }

  // ============================================================
  //  SA 精炼（分区感知：只在同一分区内交换）
  // ============================================================
  function saRefine(ind, initTemp, coolingRate, steps, onSample) {
    let cur = [...ind], best = [...cur];
    // ★ 初始优劣与接受准则同口径（含软约束惩罚），否则 hasSoft 时 best 永不更新
    const sw0 = hasSoft ? softBaseWeight : 0;
    const f0 = fitnessFull(expandToFull(best), sw0);
    let bestF = f0, curF = f0, temp = initTemp;
    const t0 = initTemp;
    // ★ 每次降温后采样：记录"当前最优/初始"的优劣比值，供运行记录表展示 SA 优化比例
    //   同时记录当前最优的关联函数均值（f(x) 口径，0~1000），只在 best 更新时重算
    let bestPen = computePenaltyAvg(expandToFull(best));
    const emit = (step) => {
      if (onSample) onSample({
        step,
        ratio: f0 > 0 ? bestF / f0 : 1,
        penAvg: bestPen,
      });
    };

    for (let s = 0; s < steps; s++) {
      if (cancelFlag) break;

      const fullInd = expandToFull(cur);
      let pos1, pos2;
      if (saWeighted) {
        // ★ 加权选择：按位置平均关联度加权（1.06^avg），高关联度位置更易被选中
        const avgs = positionAverages(fullInd);
        const weights = avgs.map(a => Math.pow(1.06, a));
        const tw = weights.reduce((s, w) => s + w, 0);
        let r = Math.random() * tw;
        pos1 = 0;
        for (let i = 0; i < N; i++) { r -= weights[i]; if (r <= 0) { pos1 = i; break; } }
      } else {
        // ★ 完全随机：两个位置均等概率选择
        pos1 = Math.floor(Math.random() * N);
      }
      pos2 = Math.floor(Math.random() * N);
      while (pos2 === pos1) pos2 = Math.floor(Math.random() * N);

      // 转回减空间坐标
      const { row: r1, col: c1 } = { row: Math.floor(pos1 / cols), col: pos1 % cols };
      const { row: r2, col: c2 } = { row: Math.floor(pos2 / cols), col: pos2 % cols };
      const rpi1 = posToReduced[`${r1},${c1}`];
      const rpi2 = posToReduced[`${r2},${c2}`];

      if (rpi1 === undefined || rpi2 === undefined) {
        temp *= coolingRate; emit(s + 1); continue;
      }

      // ★ 分区检查：两个位置必须在同一分区（或无分区约束时允许任意交换）
      if (hasPartitions) {
        const p1 = posToPartition[rpi1];
        const p2 = posToPartition[rpi2];
        if (p1 !== p2 || p1 === -1) {
          temp *= coolingRate; emit(s + 1); continue;
        }
        // 进一步检查：两个学生确实都属于该分区
        const s1 = cur[rpi1], s2 = cur[rpi2];
        if (studToPartition[s1] !== p1 || studToPartition[s2] !== p1) {
          temp *= coolingRate; emit(s + 1); continue;
        }
      }

      const nb = [...cur];
      [nb[rpi1], nb[rpi2]] = [nb[rpi2], nb[rpi1]];

      // ★ 分离/相邻约束检查（SA）：如果交换后新增了违规，拒绝交换
      const curFull2 = expandToFull(cur);
      const nbFull2 = expandToFull(nb);
      if (hasSep) {
        const curV = checkSeparationViolations(curFull2).length;
        const nbV = checkSeparationViolations(nbFull2).length;
        if (nbV > curV) { temp *= coolingRate; emit(s + 1); continue; }
      }
      if (hasAdj) {
        // 检查相邻约束违规数是否增加
        const countAdjV = (full) => {
          let v = 0;
          for (const { a, b } of adjBundles) {
            let pa = -1, pb = -1;
            for (let p = 0; p < N; p++) {
              if (full[p] === a) pa = p;
              if (full[p] === b) pb = p;
            }
            if (pa >= 0 && pb >= 0) {
              const ra = Math.floor(pa / cols), ca = pa % cols;
              const rb = Math.floor(pb / cols), cb = pb % cols;
              if (Math.abs(ra - rb) + Math.abs(ca - cb) > 1) v++;
            }
          }
          return v;
        };
        if (countAdjV(nbFull2) > countAdjV(curFull2)) { temp *= coolingRate; emit(s + 1); continue; }
      }

      // ★ SA 阶段软约束权重：保持恒定（不可随温度衰减——低温时 SA 接受率接近 0，
      //   软惩罚变化对移动接受概率几乎没有影响，衰减反而削弱了贪心精炼驱动力）
      const sw = hasSoft ? softBaseWeight : 0;
      const nf = fitnessFull(nbFull2, sw);

      const delta = nf - curF;
      if (delta < 0 || Math.random() < Math.exp(-delta / Math.max(temp, 0.01))) {
        cur = nb; curF = nf;
        if (nf < bestF) {
          best = [...nb]; bestF = nf;
          bestPen = computePenaltyAvg(expandToFull(best));
        }
      }
      temp *= coolingRate; emit(s + 1); if (temp < 0.01) break;
    }
    return best;
  }

  function positionAverages(fullInd) {
    const avgs = new Array(N);
    for (let pos = 0; pos < N; pos++) {
      const si = fullInd[pos];
      if (si === null) { avgs[pos] = 0; continue; }
      const nbrs = posNeighbors[pos];
      let sum = 0, nc = 0;
      for (let k = 0; k < nbrs.length; k++) {
        const sj = fullInd[nbrs[k]];
        if (sj !== null) { sum += assocMatrix[si][sj]; nc++; }
      }
      avgs[pos] = nc > 0 ? sum / nc : 0;
    }
    return avgs;
  }

  const hasSoft = softs.length > 0;
  // ★ 关键设计：softBaseWeight 配合惩罚项（行距离×人数），不可太大以免压倒关联度
  //   对 40 人 5×8 考场：基础适应度 ≈ 40-70，软惩罚应提供 10~30 的差异级进行重新排序
  const softBaseWeight = 5;

  // ============================================================
  //  初始化：分区感知的随机个体生成
  //  每个分区的学生随机放在其分区内的位置
  // ============================================================
  function randomIndividual() {
    const ind = new Array(reducedN);

    for (const part of partitions) {
      const { posIndices, studentIndices } = part;
      const pn = posIndices.length;
      const sn = studentIndices.length;
      if (pn === 0 || sn === 0) continue;

      // 洗牌学生列表
      const shuffledStudents = [...studentIndices];
      for (let i = shuffledStudents.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffledStudents[i], shuffledStudents[j]] = [shuffledStudents[j], shuffledStudents[i]];
      }

      // 分配到分区内的位置（一个学生对应一个位置，无循环复用）
      const count = Math.min(pn, sn);
      for (let i = 0; i < count; i++) {
        ind[posIndices[i]] = shuffledStudents[i];
      }
    }

    // 防御：确保所有减空间位置都被填充
    for (let i = 0; i < reducedN; i++) {
      if (ind[i] === undefined) {
        // 找一个尚未使用的学生填补
        const usedStudents = new Set(ind.filter(v => v !== undefined));
        for (const s of freeStudents.map((_, idx) => idx)) {
          if (!usedStudents.has(s) && studToPartition[s] === posToPartition[i]) {
            ind[i] = s;
            break;
          }
        }
      }
    }

    return ind;
  }

  // ============================================================
  //  主流程
  // ============================================================
  const startTime = performance.now();
  const analysis = analyze();

  const popSize       = 40;
  // ★ GA 迭代次数 / SA 每次降温步数：控制台可配置
  const generations   = Math.max(1, Math.min(200, parseInt(options.generations) || 35));
  const saSteps       = Math.max(10, Math.min(2000, parseInt(options.saSteps) || 80));
  const eliteCount    = 5;
  const crossoverRate = 0.85;
  const mutationRate  = 0.05;
  // ★ 变异函数分发：original=原随机对换；regional=区域感知强变异（强度由滑块控制）
  const doMutate = mutationMode === 'regional'
    ? (ind) => mutateRegional(ind)
    : (ind) => mutate(ind, mutationRate);
  // ★ 交叉算子选择：'auto' 按初始关联度方差自适应（离散→PMX，均匀→OX），
  //   'pmx'/'ox'/'gax' 则由控制台强制指定单一算子（GAX=网格邻接继承交叉）
  const crossType = crossMode === 'pmx' ? 'pmx'
    : crossMode === 'ox' ? 'ox'
    : crossMode === 'gax' ? 'gax'
    : (analysis.type === 'pmx' ? 'pmx' : 'ox');
  const saInitTemp    = 10;
  const saCoolingRate = 0.96;

  let pop = [];
  for (let i = 0; i < popSize; i++) {
    pop.push(randomIndividual());
  }

  // ============================================================
  //  个体校验：确保是合法排列（每个学生恰好出现一次）
  // ============================================================
  function validateIndividual(ind, label) {
    const seen = new Set();
    for (let i = 0; i < reducedN; i++) {
      const v = ind[i];
      if (v === undefined) {
        console.warn(`[validate ${label}] 位置${i}为undefined，修复中`);
        return false;
      }
      if (seen.has(v)) {
        console.warn(`[validate ${label}] 重复学生 ${v} 出现在位置${i}，修复中`);
        return false;
      }
      seen.add(v);
    }
    if (seen.size !== reducedN) {
      console.warn(`[validate ${label}] 只有${seen.size}个不同学生，期望${reducedN}个`);
      return false;
    }
    return true;
  }

  function fixIndividual(ind) {
    // 重建：生成一个新的随机个体替代
    return randomIndividual();
  }

  let bestOverall = null, bestOverallF = Infinity;

  // ★ SA-GA 运行记录（供演示页运行记录表展示）
  const gaGenAvgs = [];    // 每代本考场种群优劣均值
  const gaGenRecords = []; // 每代记录 { gen, avg, bestF, strongClusters, strongStudents }
  // ★ 隔代记录间隔（像 SA 采样）：控制记录条数约 30 条，末代必记
  const gaRecEvery = Math.max(1, Math.round(generations / 30));
  const saRuns = [];       // 每次 SA 精炼采样 { id, totalSteps, samples: [{step, ratio, strongClusters, strongStudents}] }
  let saRunId = 0;

  if (algoMode === 'sa') {
    // ===== 纯 SA 模式：随机初始解直接精炼，无 GA 进化 =====
    // 总降温步数取 popSize × generations，与 SA-GA 的适应度评估量大致相当，便于公平对比
    const startInd = randomIndividual();
    const totalSteps = popSize * generations;
    const run = { id: saRunId++, totalSteps, samples: [] };
    saRuns.push(run);
    const ref = saRefine(startInd, saInitTemp, saCoolingRate, totalSteps, (s) => run.samples.push(s));
    const refFull = expandToFull(ref);
    bestOverall = ref;
    bestOverallF = fitnessFull(refFull, hasSoft ? softBaseWeight : 0);
  } else {
    // ===== GA 进化（纯 GA 模式下不做 SA 精炼；SA-GA 模式下每 10 代 + 最终各精炼一次） =====
    for (let gen = 0; gen < generations; gen++) {
    if (cancelFlag) break;

    // ★ GA 阶段软约束惩罚权重：恒定全量（不可从 0 递增——早期世代无惩罚导致种群
    //   收敛到忽略软约束的局部最优，后期即便引入惩罚也无法通过交叉/变异跳出）
    const gaSw = hasSoft ? softBaseWeight : 0;

    const fits = new Array(popSize);
    for (let i = 0; i < popSize; i++) {
      const full = expandToFull(pop[i]);
      fits[i] = fitnessFull(full, gaSw);
    }

    // ★ 隔代记录（像 SA 采样）：每 gaRecEvery 代记录一次，末代必记
    let mi = 0;
    for (let i = 1; i < popSize; i++) { if (fits[i] < fits[mi]) mi = i; }
    if (fits[mi] < bestOverallF) { bestOverallF = fits[mi]; bestOverall = [...pop[mi]]; }

    if (gen % gaRecEvery === 0 || gen === generations - 1) {
      // ★ 记录本代种群优劣均值（GA 运行记录表的数据源）
      gaGenAvgs.push(fits.reduce((s, v) => s + v, 0) / fits.length);

      // ★ 强关联统计 + 关联函数均值：本代最优个体（GA 运行记录表数据源）
      const genBestFull = expandToFull(pop[mi]);
      const genStrong = countStrongMetrics(genBestFull);
      // ★ 所有子代（本代种群全体个体）的平均关联函数：种群整体口径，
      //   随代数平滑下降，趋平即说明种群整体到达瓶颈
      let popPenSum = 0;
      for (let i = 0; i < popSize; i++) popPenSum += computePenaltyAvg(expandToFull(pop[i]));
      gaGenRecords.push({
        gen: gen + 1,
        avg: gaGenAvgs[gaGenAvgs.length - 1],
        bestF: fits[mi],
        penAvg: computePenaltyAvg(genBestFull),
        penAvgPop: popPenSum / popSize,
        strongClusters: genStrong.clusters,
        strongStudents: genStrong.students,
      });
    }

    // ★ 轻量级运行时监控（仅检查最优个体，O(N)开销，不影响性能）
    if (hasSep || hasAdj) {
      const bestFull = expandToFull(pop[mi]);
      if (hasSep) {
        const vCount = checkSeparationViolations(bestFull).length;
        if (vCount > 0 || gen === 0) {
          conflictsReport.runtimeViolations.sepViolationSnapshots.push({ gen: gen + 1, count: vCount });
        }
        if (vCount > conflictsReport.runtimeViolations.worstSepCount) {
          conflictsReport.runtimeViolations.worstSepCount = vCount;
          conflictsReport.runtimeViolations.worstSepGen = gen + 1;
        }
      }
      if (hasAdj) {
        let adjV = 0;
        for (const { a, b } of adjBundles) {
          let pa = -1, pb = -1;
          for (let p = 0; p < N; p++) {
            if (bestFull[p] === a) pa = p;
            if (bestFull[p] === b) pb = p;
          }
          if (pa >= 0 && pb >= 0) {
            const ra = Math.floor(pa / cols), ca = pa % cols;
            const rb = Math.floor(pb / cols), cb = pb % cols;
            if (Math.abs(ra - rb) + Math.abs(ca - cb) > 1) adjV++;
          }
        }
        if (adjV > 0 || gen === 0) {
          conflictsReport.runtimeViolations.adjViolationSnapshots.push({ gen: gen + 1, count: adjV });
        }
        if (adjV > conflictsReport.runtimeViolations.worstAdjCount) {
          conflictsReport.runtimeViolations.worstAdjCount = adjV;
          conflictsReport.runtimeViolations.worstAdjGen = gen + 1;
        }
      }
    }

    const ranked = Array.from({ length: popSize }, (_, i) => ({ ind: pop[i], fit: fits[i] }));
    ranked.sort((a, b) => a.fit - b.fit);

    const newPop = [];
    for (let i = 0; i < eliteCount; i++) newPop.push([...ranked[i].ind]);

    while (newPop.length < popSize) {
      const p1 = tournament(pop, fits, 3);
      const p2 = tournament(pop, fits, 3);
      if (Math.random() < crossoverRate) {
        const children = partitionedCrossover(p1, p2, crossType);
        let c1 = doMutate(children[0]);
        let c2 = doMutate(children[1]);
        // 分区结构+分离/相邻约束修复
        if (hasSep) { c1 = repairSeparation(c1); c2 = repairSeparation(c2); }
        if (hasAdj) { c1 = repairAdjacent(c1); c2 = repairAdjacent(c2); }
        // 校验：非法个体则用随机个体替代
        if (!validateIndividual(c1, 'c1')) c1 = fixIndividual(c1);
        if (!validateIndividual(c2, 'c2')) c2 = fixIndividual(c2);
        newPop.push(c1);
        if (newPop.length < popSize) newPop.push(c2);
      } else {
        let m1 = doMutate(p1);
        if (hasAdj) m1 = repairAdjacent(m1);
        if (!validateIndividual(m1, 'm1')) m1 = fixIndividual(m1);
        newPop.push(m1);
      }
    }
    pop = newPop.slice(0, popSize);

    // SA 精炼（仅 SA-GA 模式），节奏由控制台"SA 执行节奏"决定：
    //   everyGen：每代轻量精炼，步数 = saSteps÷10（总步数与每10代集中一次相同，摊薄后平滑渐进）
    //   every10 ：原有做法，每 10 代集中精炼一次完整 SA
    if (algoMode === 'saga' && bestOverall) {
      if (saCadence === 'everyGen') {
        const stepsPerGen = Math.max(1, Math.round(saSteps / 10));
        // ★ 温度跨代连续衰减：前期高温探索、后期低温贪心，
        //   相当于把一次完整退火沿代数摊开，每代内再降到起温的 30%
        const progress = gen / Math.max(1, generations);
        const genTemp = Math.max(0.05, saInitTemp * Math.pow(saCoolingRate, Math.round(progress * 80)));
        const genRate = Math.pow(0.3, 1 / stepsPerGen);   // 代内降到起温的 30%
        const run = { id: saRunId++, totalSteps: stepsPerGen, samples: [] };
        saRuns.push(run);
        const ref = saRefine(bestOverall, genTemp, genRate, stepsPerGen, (s) => run.samples.push(s));
        const rfFull = expandToFull(ref);
        const rfF = fitnessFull(rfFull, hasSoft ? softBaseWeight : 0);
        if (rfF < bestOverallF) { bestOverall = ref; bestOverallF = rfF; }
        pop[0] = [...bestOverall];
      } else if (gen > 0 && gen % 10 === 0) {
        const run = { id: saRunId++, totalSteps: saSteps, samples: [] };
        saRuns.push(run);
        const ref = saRefine(bestOverall, saInitTemp, saCoolingRate, saSteps, (s) => run.samples.push(s));
        const rfFull = expandToFull(ref);
        const rfF = fitnessFull(rfFull, hasSoft ? softBaseWeight : 0);
        if (rfF < bestOverallF) { bestOverall = ref; bestOverallF = rfF; }
        pop[0] = [...bestOverall];
      }
    }

    if (onProgress) onProgress({ gen: gen + 1, total: generations, bestF: bestOverallF, analysis });
    await sleep(0);
    }
  }

  // 最终 SA 精炼（仅 SA-GA 模式；步数与循环内每次精炼一致以保持总预算相当）
  if (algoMode === 'saga' && bestOverall && !cancelFlag) {
    const finalSteps = saCadence === 'everyGen' ? Math.max(1, Math.round(saSteps / 10)) : saSteps;
    const run = { id: saRunId++, totalSteps: finalSteps, samples: [] };
    saRuns.push(run);
    const final = saRefine(bestOverall, 8, 0.96, finalSteps, (s) => run.samples.push(s));
    const ffFull = expandToFull(final);
    const ff = fitnessFull(ffFull, hasSoft ? softBaseWeight : 0);
    if (ff < bestOverallF) { bestOverall = final; bestOverallF = ff; }
  }

  // 展开最终结果为完整 individual
  const finalFull = expandToFull(bestOverall);

  // ★ 后优化：检查软性约束的违反率
  const SOFT_VIOLATION_THRESHOLD = 0.5; // 50% 阈值
  for (const softMeta of (conflictsReport.constraintMeta.softRegionConstraints || [])) {
    const { description, bounds, studentCount, studentIndices } = softMeta;
    if (!studentIndices || studentIndices.length === 0) continue;

    const { rMin, rMax, cMin, cMax } = bounds;
    let insideCount = 0;

    for (const si of studentIndices) {
      // si 是全局学生索引，查找其在 finalFull 中的位置
      const pos = finalFull.indexOf(si);
      if (pos === -1) continue; // 学生不在该考场（被分配到其他考场）
      const row = Math.floor(pos / cols);
      const col = pos % cols;
      if (row >= rMin && row <= rMax && col >= cMin && col <= cMax) {
        insideCount++;
      }
    }

    const outsideCount = studentCount - insideCount;
    const violationRatio = studentCount > 0 ? outsideCount / studentCount : 0;

    if (outsideCount > 0) {
      // 违反率 > 阈值 → 上报为软性约束冲突
      if (violationRatio > SOFT_VIOLATION_THRESHOLD) {
        const availablePos = (rMax - rMin + 1) * (cMax - cMin + 1);
        conflictsReport.resourceInsufficiency.push({
          type: 'region_overflow',
          description: description,
          demand: studentCount,
          supply: availablePos - outsideCount,
          deficit: outsideCount,
          constraintNature: 'soft',
          violationRatio: Math.round(violationRatio * 100) / 100,
          detail: `${description}: ${studentCount}名学生中${outsideCount}人（${(violationRatio*100).toFixed(0)}%）未被安排在区域${rMin+1}-${rMax+1}排，违反率超${(SOFT_VIOLATION_THRESHOLD*100).toFixed(0)}%阈值`,
          regionBounds: { rMin, rMax, cMin, cMax, rows, cols },
        });
      }
    }
  }

  const elapsed = ((performance.now() - startTime) / 1000).toFixed(2);
  return { individual: finalFull, fitness: bestOverallF, assocAvg: computeAssocAvg(finalFull), penAvg: computePenaltyAvg(finalFull), elapsed: parseFloat(elapsed), analysis, conflicts: conflictsReport, gaGenAvgs, gaGenRecords, saRuns };
}

// ==================================================================
//  可复用：individual → seatMap 转换
// ==================================================================
function individualToSeatMap(ind, cols, rows) {
  const map = Array.from({ length: rows }, () => Array(cols).fill(null));
  for (let p = 0; p < ind.length; p++) {
    map[Math.floor(p / cols)][p % cols] = ind[p];
  }
  return map;
}

// ==================================================================
//  演示页：runRandomSeat（纯随机排座，作为 SA-GA 对比基准）
//  多考场：学生按考场顺序连续编号，考场内 Fisher-Yates 洗牌
// ==================================================================
function runRandomSeat() {
  if (!assocMatrix || isOptimizing) return;

  const cfg = getDemoConfig();
  const sizes = distributeStudents(assocMatrix.length, cfg.numRooms);
  const globalOrder = Array.from({ length: assocMatrix.length }, (_, i) => i);

  roomSeatMaps = [];
  let offset = 0;
  for (let ri = 0; ri < sizes.length; ri++) {
    const n = sizes[ri];
    const roomStudents = globalOrder.slice(offset, offset + n);
    // Fisher-Yates
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [roomStudents[i], roomStudents[j]] = [roomStudents[j], roomStudents[i]];
    }
    roomSeatMaps.push(individualToSeatMap(roomStudents, cfg.cols, cfg.rows));
    offset += n;
  }

  lastMethod = 'random';
  btnExportSeat.disabled = false;

  const stats = getAllAverages();
  demoStatus.textContent = stats
    ? `🔀 随机排座 | ${sizes.length}考场 | 总均值: ${stats.overallAvg.toFixed(2)} | 最低: ${stats.minAvg.toFixed(2)} | 最高: ${stats.maxAvg.toFixed(2)}`
    : '🔀 随机排座完成';

  renderRooms();
  updateStats();
}

// ==================================================================
//  演示页：runSAGA（多考场 SA-GA，无约束，桥接到演示 UI）
// ==================================================================
async function runSAGA() {
  if (!assocMatrix || isOptimizing) return;
  isOptimizing = true;
  cancelFlag = false;

  try {
    const cfg = getDemoConfig();
    const N = assocMatrix.length;
    const sizes = distributeStudents(N, cfg.numRooms);

    const roomConfigs = sizes.map((n, i) => ({
      name: `考场${i + 1}`,
      roomIndex: i,
      rows: cfg.rows,
      cols: cfg.cols,
      studentsInRoom: n,
    }));

    demoStatus.textContent = `分析数据 & 初始化参数（${roomConfigs.length} 考场）...`;
    await sleep(30);

    // ★ 读取控制台算法选项
    const algoOptions = {
      algorithm: inputAlgoSelect.value || 'saga',             // saga/ga/sa
      metric:    inputMetricSelect.value || 'penalty',        // penalty/avg
      generations: parseInt(inputGAGenerations.value) || 35,  // GA 迭代次数
      saSteps:     parseInt(inputSASteps.value) || 80,        // 每次 SA 降温步数
      saCadence:   inputSACadence ? inputSACadence.value || 'everyGen' : 'everyGen', // everyGen=每代微量执行；every10=每10代集中执行（原有做法）
      saWeighted: inputSASelect.value !== 'random',          // weighted→true，random→false
      crossType:  inputCrossType.value || 'auto',             // auto/pmx/ox
      mutationMode:     inputMutationMode ? inputMutationMode.value || 'original' : 'original',   // original/regional
      mutationStrength: inputMutationStrength ? Math.max(0, Math.min(100, parseInt(inputMutationStrength.value) || 0)) : 30, // 0~100
    };

    // ★ 多考场划分策略（五选一，便于横向比对）
    const roomStrategy = inputRoomStrategy ? (inputRoomStrategy.value || 'random') : 'random';
    const strategyNames = {
      random:    '随机划分+独立优化（原做法）',
      global:    '全局统一编码',
      partition: '图划分+独立优化',
      iterative: '迭代式跨考场交换',
      hybrid:    '混合策略（分层流水线）',
    };
    const progressCb = (p) => {
      const where = p.label || `考场 ${p.room}/${p.total}`;
      if (p.phase === 'optimizing') {
        demoStatus.textContent = `${where} 初始化...`;
      } else if (p.gen !== undefined) {
        demoStatus.textContent =
          `${where} | 第 ${p.gen}/${p.genTotal} 代 | 最优均值: ${p.bestF.toFixed(2)}`;
      }
    };

    let results;
    if (roomStrategy === 'global') {
      // ===== 策略2：全局统一编码（划分 + 排座联合优化） =====
      demoStatus.textContent = `全局统一编码优化（${roomConfigs.length} 考场联合）...`;
      await sleep(30);
      results = await optimizeMultiRoomGlobal(roomConfigs, assocMatrix, (p) => {
        progressCb({ ...p, label: p.label || '全局' });
      }, algoOptions);
    } else if (roomStrategy === 'hybrid') {
      // ===== 策略5：混合策略（图划分→独立优化→跨场交换→全局精修） =====
      demoStatus.textContent = `混合策略流水线启动（${roomConfigs.length} 考场）...`;
      await sleep(30);
      results = await optimizeMultiRoomHybrid(roomConfigs, assocMatrix, (p) => {
        progressCb({ ...p, label: p.label || '混合' });
      }, algoOptions);
    } else {
      // ===== 策略1/3/4：先得到分组，再按策略调度 =====
      const groups = roomStrategy === 'partition'
        ? partitionGroupsGraph(N, sizes, assocMatrix)
        : partitionGroupsRandom(N, sizes);

      if (roomStrategy === 'iterative') {
        // ===== 策略4：SA-GA 与跨考场交换交替迭代 =====
        results = await optimizeMultiRoomIterative(roomConfigs, groups, assocMatrix, progressCb, algoOptions, 3);
      } else {
        // ===== 策略1（随机划分）/ 策略3（图划分）：各考场独立 SA-GA =====
        results = [];
        for (let ri = 0; ri < roomConfigs.length; ri++) {
          if (cancelFlag) break;
          const room = roomConfigs[ri];
          if (roomStrategy === 'partition' && ri === 0) {
            demoStatus.textContent = '图划分完成，开始逐考场优化...';
            await sleep(30);
          }
          const r = await optimizeRoomGroup(groups[ri], room, assocMatrix, algoOptions, (p) => {
            progressCb({ ...p, room: ri + 1, total: roomConfigs.length });
          });
          if (r) results.push(r);
        }
      }
    }

    if (!cancelFlag) {
      // 结果统一用 globalIndices 映射：seatMap 存局部索引 → 全局学生索引
      // （兼容旧结果：无 globalIndices 时退回 studentStart 偏移）
      roomSeatMaps = results.map(r =>
        r.seatMap.map(row => row.map(v => {
          if (v === null || v === undefined) return null;
          return r.globalIndices ? r.globalIndices[v] : v + (r.studentStart || 0);
        }))
      );
      lastMethod = 'saga';
      btnExportSeat.disabled = false;
      const totalTime = results.reduce((s, r) => s + r.elapsed, 0).toFixed(2);
      const stats = getAllAverages();
      const penAvg = results.reduce((s, r) => s + (r.penAvg ?? r.assocAvg ?? 0), 0) / (results.length || 1);
      demoStatus.textContent = stats
        ? `🧬 完成[${strategyNames[roomStrategy] || roomStrategy}] | ${totalTime}s | ${roomConfigs.length}考场 | 总均值: ${stats.overallAvg.toFixed(2)} | 代价均值: ${penAvg.toFixed(2)}`
        : `🧬 完成[${strategyNames[roomStrategy] || roomStrategy}] | ${totalTime}s`;
    } else {
      demoStatus.textContent = '⏹ 已取消';
    }
    renderRooms();
    updateStats();
    renderRunRecords(results);
  } catch (err) {
    console.error('SA-GA 异常:', err);
    demoStatus.textContent = '❌ 算法异常: ' + err.message;
  } finally {
    isOptimizing = false;
  }
}

// ==================================================================
//  渲染 SA-GA 运行记录（GA 每代均值表 + SA 优化比例表）
//  调用时机：runSAGA 完成后；results 为 optimizeMultiRoom 的返回值
// ==================================================================
function renderRunRecords(results) {
  const container = document.getElementById('runRecords');
  if (!container) return;
  if (!results || results.length === 0) { container.innerHTML = ''; return; }

  // ---- GA 表：每一代 = 各考场该代种群均值之平均 + 强关联统计（本代最优个体） ----
  const genCount = Math.max(...results.map(r => ((r.gaGenRecords || r.gaGenAvgs || [])).length), 0);
  const gaRows = [];
  for (let g = 0; g < genCount; g++) {
    let sum = 0, cnt = 0, cSum = 0, sSum = 0, pSum = 0, ppSum = 0, genLabel = g + 1;
    for (const r of results) {
      const rec = (r.gaGenRecords || [])[g];
      if (rec) {
        genLabel = rec.gen;  // 隔代采样记录时使用记录的真实代数
        sum += rec.avg; cSum += rec.strongClusters || 0; sSum += rec.strongStudents || 0;
        pSum += rec.penAvg || 0; ppSum += rec.penAvgPop || 0; cnt++;
      } else {
        const v = (r.gaGenAvgs || [])[g];
        if (v !== undefined) { sum += v; cnt++; }
      }
    }
    if (cnt > 0) gaRows.push({
      gen: genLabel,
      avg: sum / cnt,
      penAvg: pSum / cnt,
      penAvgPop: ppSum / cnt,   // 种群平均关联函数：各考场该代全部子代均值之平均
      strongClusters: Math.round(cSum / cnt),
      strongStudents: Math.round(sSum / cnt),
    });
  }

  // ---- SA 表：所有 SA 运行按"降温步数"对齐，每步取各次 SA 优化比例的平均 ----
  const allRuns = [];
  for (const r of results) {
    for (const run of (r.saRuns || [])) {
      if (run.samples && run.samples.length > 0) allRuns.push(run);
    }
  }

  const saRows = [];
  if (allRuns.length > 0) {
    // ★ 横轴 = 单次 SA 的降温步数（即控制台设置的 SA 迭代次数），
    //   而不是所有运行步数之和；每一步的值 = 所有 SA 运行在该步的平均
    const maxSteps = Math.max(...allRuns.map(run => run.totalSteps));
    // ★ 找一个间隔（每多少次降温输出一次）使输出次数落在 20~40 之间
    let interval = Math.max(1, Math.round(maxSteps / 30));
    let count = Math.ceil(maxSteps / interval);
    while (count > 40) { interval++; count = Math.ceil(maxSteps / interval); }
    while (count < 20 && interval > 1) { interval--; count = Math.ceil(maxSteps / interval); }

    for (let m = 1; m <= count; m++) {
      const target = m * interval;
      let sum = 0, cnt = 0, pSum = 0;
      for (const run of allRuns) {
        // 该运行在第 target 步时的采样：超过其总步数则取最后一步
        const lastStep = run.samples[run.samples.length - 1].step;
        const idx = Math.min(target, lastStep);
        const sample = run.samples[idx - 1] || run.samples[run.samples.length - 1];
        if (sample) {
          sum += sample.ratio; cnt++;
          pSum += sample.penAvg || 0;
        }
      }
      if (cnt > 0) saRows.push({
        step: target,
        ratio: sum / cnt,
        penAvg: pSum / cnt,
      });
    }
  }

  // ---- 组装 HTML ----
  const fmt3 = v => v.toFixed(3);
  const pct1 = v => ((1 - v) * 100).toFixed(1) + '%';
  // ★ 口径说明随控制台选择动态变化
  const metricLabel = (inputMetricSelect && inputMetricSelect.value === 'avg')
    ? '关联度均值口径（0~100，原始计算方式）'
    : '关联函数口径（f(x)∈0~1000，f(50)=100，凸函数放大高关联对代价 → 目标减少强关联对）';
  // ★ 运行时间汇总
  const totalTime = results.reduce((s, r) => s + (r.elapsed || 0), 0);
  const timeHtml = `
    <div class="run-record-block">
      <h4>⏱ 运行时间<span class="badge">所有考场优化总耗时</span></h4>
      <div class="run-table-wrap"><p style="margin:6px 0;font-size:15px;"><strong>${totalTime.toFixed(2)} s</strong>（${results.length} 个考场，平均 ${(totalTime / (results.length || 1)).toFixed(2)} s/考场）</p></div>
    </div>`;

  let gaHtml = '';
  if (gaRows.length > 0) {
    // ★ 较第1代改善：按关联函数（最优个体 penAvg）计算，而非优劣均值
    const basePen = gaRows[0].penAvg ?? gaRows[0].avg;
    gaHtml = `
      <div class="run-record-block">
        <h4>🧬 GA 每代优劣均值<span class="badge">各考场该代种群优劣均值之平均（${metricLabel}），越小越好；改善按关联函数计算；强关联簇=关联度≥70的相邻对，强关联学生=邻居均值≥50；关联函数=本代最优个体（历史冠军，呈平台-突跳形态）；种群平均关联函数=该代全部子代的平均关联函数（各考场平均），平滑反映种群整体进展，趋平即到达瓶颈</span></h4>
        <div class="run-table-wrap">
          <table class="run-table">
            <thead><tr><th>代数</th><th>优劣均值</th><th>较第1代改善</th><th>关联函数</th><th>强关联簇</th><th>强关联学生</th><th>种群平均关联函数</th></tr></thead>
            <tbody>
              ${gaRows.map(r => `<tr><td>${r.gen}</td><td class="num">${fmt3(r.avg)}</td><td class="num">${pct1((r.penAvg ?? r.avg) / basePen)}</td><td class="num">${r.penAvg != null ? fmt3(r.penAvg) : '--'}</td><td class="num">${r.strongClusters ?? '--'}</td><td class="num">${r.strongStudents ?? '--'}</td><td class="num">${r.penAvgPop != null ? fmt3(r.penAvgPop) : '--'}</td></tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  let saHtml = '';
  if (saRows.length > 0) {
    saHtml = `
      <div class="run-record-block">
        <h4>🔥 SA 优化比例<span class="badge">横轴=单次 SA 的降温步数（每次 SA 的迭代次数）；每步取所有次 SA 运行在该步的平均；优化比例=当前最优 ÷ 本次初始优劣值</span></h4>
        <div class="run-table-wrap">
          <table class="run-table">
            <thead><tr><th>降温次数</th><th>平均优化比例</th><th>相对初始优化</th><th>关联函数</th></tr></thead>
            <tbody>
              ${saRows.map(r => `<tr><td>${r.step}</td><td class="num">${fmt3(r.ratio)}</td><td class="num">${pct1(r.ratio)}</td><td class="num">${r.penAvg != null ? fmt3(r.penAvg) : '--'}</td></tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  // ★ 保存本次运行记录数据，供"导出运行记录"按钮使用
  lastRunRecord = { gaRows, saRows, totalTime };
  btnExportRunRecords.disabled = !(gaRows.length > 0 || saRows.length > 0);

  container.innerHTML = timeHtml + gaHtml + saHtml;
}

// ==================================================================
//  导出 SA-GA 运行记录（CSV：GA 每代均值表 + SA 优化比例表）
// ==================================================================
function exportRunRecords() {
  if (!lastRunRecord || (!lastRunRecord.gaRows.length && !lastRunRecord.saRows.length)) {
    return showToast('暂无运行记录，请先运行 SA-GA 排座');
  }

  const rows = [];
  if (lastRunRecord.totalTime !== undefined) {
    rows.push(`运行时间: ${lastRunRecord.totalTime.toFixed(2)}s`);
    rows.push('');
  }
  if (lastRunRecord.gaRows.length) {
    rows.push('SA-GA 运行记录 | GA 每代优劣均值（各考场该代种群均值之平均，较第1代改善按关联函数计算）');
    rows.push('代数,优劣均值,较第1代改善,关联函数,强关联簇,强关联学生,种群平均关联函数');
    const basePen = lastRunRecord.gaRows[0].penAvg ?? lastRunRecord.gaRows[0].avg;
    for (const r of lastRunRecord.gaRows) {
      const improve = (1 - (r.penAvg ?? r.avg) / basePen) * 100;
      rows.push([r.gen, r.avg.toFixed(3), improve.toFixed(1) + '%', r.penAvg != null ? r.penAvg.toFixed(3) : '', r.strongClusters ?? '', r.strongStudents ?? '', r.penAvgPop != null ? r.penAvgPop.toFixed(3) : ''].join(','));
    }
    rows.push('');
  }

  if (lastRunRecord.saRows.length) {
    rows.push('SA 优化比例（横轴=单次 SA 的降温步数；每步取所有次 SA 运行在该步的平均；优化比例=当前最优 ÷ 本次初始优劣值）');
    rows.push('降温次数,平均优化比例,相对初始优化,关联函数');
    for (const r of lastRunRecord.saRows) {
      const improve = (1 - r.ratio) * 100;
      rows.push([r.step, r.ratio.toFixed(3), improve.toFixed(1) + '%', r.penAvg != null ? r.penAvg.toFixed(3) : ''].join(','));
    }
  }

  const dateStr = new Date().toISOString().slice(0, 10);
  downloadCSV(rows.join('\n'), `SA-GA运行记录_${dateStr}.csv`);
  showToast('运行记录已导出');
}

// ==================================================================
//  多考场优化（供 Agent 调用）
//  返回: [{ roomIndex, roomName, seatMap, individual, fitness, elapsed }]
// ==================================================================
async function optimizeMultiRoom(roomConfigs, allAssocMatrix, onProgress, constraints = [], totalStudentCount = 0, options = {}) {
  const results = [];
  let studentOffset = 0;

  for (let ri = 0; ri < roomConfigs.length; ri++) {
    if (cancelFlag) break;
    const room = roomConfigs[ri];
    const { rows, cols, studentsInRoom } = room;

    // 提取该考场对应考生的关联度子矩阵
    const indices = Array.from({ length: studentsInRoom }, (_, i) => studentOffset + i);
    const subMatrix = Array.from({ length: studentsInRoom }, () => Array(studentsInRoom).fill(0));
    for (let i = 0; i < studentsInRoom; i++) {
      for (let j = i + 1; j < studentsInRoom; j++) {
        subMatrix[i][j] = allAssocMatrix[indices[i]][indices[j]];
        subMatrix[j][i] = subMatrix[i][j];
      }
    }

    // === 筛选并转换该考场的约束（全局索引 → 局部索引） ===
    const roomConstraints = [];
    for (const c of constraints) {
      // 判断该约束是否影响本考场
      const roomIdx = c.roomIndex !== undefined ? c.roomIndex : null;

      if (roomIdx !== null && roomIdx !== ri) continue; // 指定了其他考场

      // 找出属于本考场的受约束学生（全局→局部）
      const localStudents = [];
      for (const gIdx of (c.students || [])) {
        const lIdx = gIdx - studentOffset;
        if (lIdx >= 0 && lIdx < studentsInRoom) {
          localStudents.push(lIdx);
        }
      }

      if (localStudents.length === 0 && roomIdx === ri) continue; // 指定本考场但无相关学生

      const converted = {
        type: c.type,
        description: c.description,
        students: localStudents,
        pinpoint: c.pinpoint || null,
        region: c.region || null,
      };

      // 传递动态约束字段（索引转换为局部）
      if (c.separation) {
        const localPairs = [];
        for (const [a, b] of (c.separation.pairs || [])) {
          const la = a - studentOffset;
          const lb = b - studentOffset;
          if (la >= 0 && la < studentsInRoom && lb >= 0 && lb < studentsInRoom) {
            localPairs.push([la, lb]);
          }
        }
        if (localPairs.length > 0) {
          converted.separation = { pairs: localPairs, distance: c.separation.distance };
        }
      }

      if (c.aggregation) {
        const localBundles = [];
        for (const [a, b] of (c.aggregation.bundles || [])) {
          const la = a - studentOffset;
          const lb = b - studentOffset;
          if (la >= 0 && la < studentsInRoom && lb >= 0 && lb < studentsInRoom) {
            localBundles.push([la, lb]);
          }
        }
        converted.aggregation = { mode: c.aggregation.mode };
        if (localBundles.length > 0) {
          converted.aggregation.bundles = localBundles;
        }
      }

      if (c.distribution) {
        converted.distribution = { ...c.distribution };
      }

      roomConstraints.push(converted);
    }

    if (onProgress) onProgress({ room: ri + 1, total: roomConfigs.length, phase: 'optimizing' });

    const result = await optimizeSeating({
      numStudents: studentsInRoom,
      cols: cols,
      rows: rows,
      assocMatrix: subMatrix,
      constraints: roomConstraints,  // ← 传入该考场约束
      options,                       // ← 透传算法选项（SA 加权 / 交叉算子）
      onProgress: (p) => {
        if (onProgress) onProgress({
          room: ri + 1, total: roomConfigs.length,
          phase: 'running',
          gen: p.gen, genTotal: p.total,
          bestF: p.bestF,
        });
      },
    });

    results.push({
      roomIndex: ri,
      roomName: room.name || `考场${ri + 1}`,
      rows, cols,
      globalIndices: indices,   // 局部索引 → 全局学生索引映射（与各划分策略统一口径）
      seatMap: individualToSeatMap(result.individual, cols, rows),
      individual: result.individual,
      fitness: result.fitness,
      assocAvg: result.assocAvg ?? result.fitness,
      penAvg: result.penAvg ?? result.fitness,
      elapsed: result.elapsed,
      analysis: result.analysis,
      studentStart: studentOffset,
      studentEnd: studentOffset + studentsInRoom - 1,
      conflicts: result.conflicts || null,  // ★ 优化Agent约束冲突分析结果
      gaGenAvgs: result.gaGenAvgs || [],
      gaGenRecords: result.gaGenRecords || [],
      saRuns: result.saRuns || [],
    });

    studentOffset += studentsInRoom;
  }

  return results;
}

// ==================================================================
//  多考场划分策略（演示页四选一，便于横向比对）
//  1) random    ：随机划分 + 各考场独立 SA-GA（原做法基线）
//  2) global    ：全局统一编码 —— 所有考场座位拍平为一条全局染色体，
//                 "谁在哪个考场"与"考场内怎么坐"联合优化，跨考场对惩罚天然为 0
//  3) partition ：图划分 —— 先贪心切断高关联边（高关联对尽量分入不同考场），再各考场独立 SA-GA
//  4) iterative ：迭代式 —— 随机划分 → 各考场 SA-GA → 跨考场交换高压学生 → 再优化，交替若干轮
// ==================================================================

/** 生成 [0..n-1] 的随机洗牌数组 */
function shuffledIndices(n) {
  const arr = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/** 策略1（原做法基线）：随机划分 —— 学生随机洗牌后按各考场人数切块 */
function partitionGroupsRandom(numStudents, sizes) {
  const order = shuffledIndices(numStudents);
  const groups = [];
  let offset = 0;
  for (const n of sizes) {
    groups.push(order.slice(offset, offset + n));
    offset += n;
  }
  return groups;
}

/** 策略3（图划分）：贪心切断高关联边 —— 按关联度降序遍历学生对，尽量分入不同考场 */
function partitionGroupsGraph(numStudents, sizes, allAssocMatrix) {
  const numRooms = sizes.length;
  const groups = Array.from({ length: numRooms }, () => []);
  if (numRooms <= 1) {
    groups[0] = Array.from({ length: numStudents }, (_, i) => i);
    return groups;
  }
  const remain = sizes.slice();
  const assign = Array(numStudents).fill(-1);

  // 所有无序对按关联度降序（N 很大时只保留高关联边，控制排序规模）
  const pairs = [];
  const pairThreshold = numStudents > 800 ? 40 : 0;
  for (let i = 0; i < numStudents; i++)
    for (let j = i + 1; j < numStudents; j++)
      if (allAssocMatrix[i][j] > pairThreshold) pairs.push({ a: i, b: j, v: allAssocMatrix[i][j] });
  pairs.sort((x, y) => y.v - x.v);

  // 选剩余容量最大的考场（可排除某考场；并列时随机取一）
  const pickRoom = (exclude = -1) => {
    const cands = [];
    for (let r = 0; r < numRooms; r++)
      if (r !== exclude && remain[r] > 0) cands.push(r);
    if (cands.length === 0) return -1;
    let best = cands[0];
    for (const r of cands)
      if (remain[r] > remain[best] || (remain[r] === remain[best] && Math.random() < 0.5)) best = r;
    return best;
  };

  for (const { a, b } of pairs) {
    if (remain.every(r => r <= 0)) break;
    const ua = assign[a] === -1, ub = assign[b] === -1;
    if (ua && ub) {
      // 两人都未分配：只要还有 ≥2 个考场有容量就强制分开
      const roomsWithCap = remain.filter(r => r > 0).length;
      const ra = pickRoom();
      if (ra < 0) break;
      assign[a] = ra; groups[ra].push(a); remain[ra]--;
      if (roomsWithCap >= 2) {
        const rb = pickRoom(ra);
        if (rb >= 0) { assign[b] = rb; groups[rb].push(b); remain[rb]--; }
      }
    } else if (ua || ub) {
      // 一人已分配：另一人优先分到"不同"考场（尽量避免同考场）
      const s = ua ? a : b;
      const rt = pickRoom(assign[ua ? b : a]);
      const target = rt >= 0 ? rt : pickRoom(); // 实在没有其他考场可去时才允许同考场
      if (target >= 0) { assign[s] = target; groups[target].push(s); remain[target]--; }
    }
    // 两人均已分配：该边无法再切割，跳过
  }

  // 剩余未分配学生：进剩余容量允许、且与已分配成员关联度总和最小的考场
  for (let s = 0; s < numStudents; s++) {
    if (assign[s] !== -1) continue;
    let best = -1, bestCost = Infinity;
    for (let r = 0; r < numRooms; r++) {
      if (remain[r] <= 0) continue;
      let cost = 0;
      for (const m of groups[r]) cost += allAssocMatrix[s][m];
      if (cost < bestCost - 1e-9) { bestCost = cost; best = r; }
    }
    if (best < 0) best = pickRoom();
    if (best < 0) best = 0;
    assign[s] = best; groups[best].push(s); remain[best]--;
  }
  return groups;
}

/** 单考场优化封装：给定全局学生索引，提取子矩阵后调用 optimizeSeating */
async function optimizeRoomGroup(globalIndices, room, allAssocMatrix, options, onProgress) {
  const n = globalIndices.length;
  if (n === 0) return null;
  const subMatrix = Array.from({ length: n }, () => Array(n).fill(0));
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      subMatrix[i][j] = allAssocMatrix[globalIndices[i]][globalIndices[j]];
      subMatrix[j][i] = subMatrix[i][j];
    }
  const result = await optimizeSeating({
    numStudents: n,
    cols: room.cols,
    rows: room.rows,
    assocMatrix: subMatrix,
    constraints: [],
    options,
    onProgress,
  });
  return {
    roomIndex: room.roomIndex,
    roomName: room.name || `考场${room.roomIndex + 1}`,
    rows: room.rows, cols: room.cols,
    globalIndices,   // 局部索引 → 全局学生索引映射
    seatMap: individualToSeatMap(result.individual, room.cols, room.rows),
    individual: result.individual,
    fitness: result.fitness,
    assocAvg: result.assocAvg ?? result.fitness,
    penAvg: result.penAvg ?? result.fitness,
    elapsed: result.elapsed,
    conflicts: result.conflicts || null,
    gaGenAvgs: result.gaGenAvgs || [],
    gaGenRecords: result.gaGenRecords || [],
    saRuns: result.saRuns || [],
  };
}

/** 策略4（迭代式）辅助：学生 s 放入成员列表 members 中的平均关联代价 */
function memberCost(s, members, allAssocMatrix) {
  let sum = 0;
  for (const m of members) sum += assocPenalty(allAssocMatrix[s][m]);
  return members.length > 0 ? sum / members.length : 0;
}

/** 策略4（迭代式）辅助：跨考场交换 —— 找各考场内高关联对，把其中一方换到"预估代价下降最大"的其他考场 */
function crossRoomSwapGroups(groups, allAssocMatrix) {
  const numRooms = groups.length;
  if (numRooms < 2) return groups;
  const members = groups.map(g => g.slice());

  // 收集各考场内关联度 ≥50 的学生对，按关联度降序
  const pairs = [];
  for (let ri = 0; ri < numRooms; ri++) {
    const g = groups[ri];
    for (let i = 0; i < g.length; i++)
      for (let j = i + 1; j < g.length; j++)
        if (allAssocMatrix[g[i]][g[j]] >= 50)
          pairs.push({ a: g[i], b: g[j], v: allAssocMatrix[g[i]][g[j]] });
  }
  pairs.sort((x, y) => y.v - x.v);
  const pairLimit = 300;
  if (pairs.length > pairLimit) pairs.length = pairLimit;

  const pos = new Map(); // 学生 → [考场, 组内下标]
  members.forEach((g, ri) => g.forEach((s, i) => pos.set(s, [ri, i])));

  const maxSwaps = numRooms * 2;
  let swaps = 0;
  for (const p of pairs) {
    if (swaps >= maxSwaps) break;
    const pa = pos.get(p.a), pb = pos.get(p.b);
    if (!pa || !pb || pa[0] !== pb[0]) continue; // 已被之前的交换拆开
    const ra = pa[0], ia = pa[1];
    const costA_in_ra = memberCost(p.a, members[ra].filter(x => x !== p.a), allAssocMatrix);
    let bestGain = 0, bestRt = -1, bestIc = -1;
    for (let rt = 0; rt < numRooms; rt++) {
      if (rt === ra || members[rt].length === 0) continue;
      for (let ic = 0; ic < members[rt].length; ic++) {
        const c = members[rt][ic];
        const costC_in_rt = memberCost(c, members[rt].filter(x => x !== c), allAssocMatrix);
        // 交换后的成员列表（a → rt，c → ra）
        const raAfter = members[ra].map(x => x === p.a ? c : x);
        const rtAfter = members[rt].map(x => x === c ? p.a : x);
        const gain = costA_in_ra + costC_in_rt
          - memberCost(p.a, rtAfter.filter(x => x !== p.a), allAssocMatrix)
          - memberCost(c, raAfter.filter(x => x !== c), allAssocMatrix);
        if (gain > bestGain + 1e-9) { bestGain = gain; bestRt = rt; bestIc = ic; }
      }
    }
    if (bestRt >= 0) {
      const c = members[bestRt][bestIc];
      members[ra][ia] = c;
      members[bestRt][bestIc] = p.a;
      pos.set(p.a, [bestRt, bestIc]);
      pos.set(c, [ra, ia]);
      swaps++;
    }
  }
  return members;
}

/** 策略4（迭代式）：各考场 SA-GA → 跨考场交换高压学生 → 再优化，交替若干轮 */
async function optimizeMultiRoomIterative(roomConfigs, initGroups, allAssocMatrix, onProgress, options = {}, rounds = 3) {
  const startTime = performance.now();
  let groups = initGroups.map(g => g.slice());
  let results = [];

  for (let round = 0; round < rounds; round++) {
    if (cancelFlag) break;
    // 第一轮全量代数，后续轮次递减（分组已接近合理，只需轻量精炼）
    const scale = round === 0 ? 1 : Math.max(0.35, 0.6 - 0.1 * round);
    const roomOpts = { ...options, generations: Math.max(1, Math.round((parseInt(options.generations) || 35) * scale)) };
    results = [];
    for (let ri = 0; ri < roomConfigs.length; ri++) {
      if (cancelFlag) break;
      const room = { ...roomConfigs[ri], roomIndex: ri };
      const label = `第 ${round + 1}/${rounds}轮 考场 ${ri + 1}/${roomConfigs.length}`;
      if (onProgress) onProgress({ label, phase: 'optimizing' });
      const r = await optimizeRoomGroup(groups[ri], room, allAssocMatrix, roomOpts, (p) => {
        if (onProgress && p.gen !== undefined)
          onProgress({ label, gen: p.gen, genTotal: p.total, bestF: p.bestF });
      });
      if (r) { r.round = round + 1; results.push(r); }
      await sleep(0);
    }
    if (cancelFlag || round === rounds - 1) break;
    if (onProgress) onProgress({ label: `第 ${round + 1}轮完成，跨考场交换高压学生...`, phase: 'swapping' });
    groups = crossRoomSwapGroups(groups, allAssocMatrix);
  }

  // 用最后一轮耗时填充（elapsed 仅作展示汇总用）
  const gElapsed = parseFloat(((performance.now() - startTime) / 1000 / (results.length || 1)).toFixed(2));
  for (const r of results) if (!r.elapsed) r.elapsed = gElapsed;
  return results;
}

/** GAX（网格邻接继承交叉）通用构建器：
 *  从两个父代收集"好的邻接边"（网格上相邻、且关联代价低的学生对），
 *  用贪心方式构建子代：每一步优先继承父代的低代价邻接关系（边重组启发式：
 *  剩余可继承边多者优先，平手取关联代价更低者）；无可用继承边（冲突）时，
 *  用未使用学生中与当前学生关联代价最低者填充。
 *  p1/p2：父代在位置序上的基因数组；edges：[[i,j],...] 位置下标对的网格邻接；
 *  costFn：(geneA, geneB) → 关联代价（越低越适合相邻） */
function gaxBuildChild(p1, p2, edges, costFn) {
  const n = p1.length;
  if (n <= 1) return p1.slice();
  // 邻接继承表：学生基因 → 伙伴集合（仅继承自父代的网格邻接）
  const partners = new Map();
  const addEdge = (x, y) => {
    if (!partners.has(x)) partners.set(x, new Set());
    if (!partners.has(y)) partners.set(y, new Set());
    partners.get(x).add(y);
    partners.get(y).add(x);
  };
  for (const [i, j] of edges) {
    addEdge(p1[i], p1[j]);
    addEdge(p2[i], p2[j]);
  }
  const used = new Set();
  const child = new Array(n);
  // 起点：随机取一个父代的首位基因（保留父代信息）
  let cur = Math.random() < 0.5 ? p1[0] : p2[0];
  child[0] = cur; used.add(cur);
  for (let k = 1; k < n; k++) {
    // 候选：当前学生的未使用继承伙伴
    let best = -1, bestDeg = -1, bestCost = Infinity;
    for (const x of (partners.get(cur) || [])) {
      if (used.has(x)) continue;
      let deg = 0;
      for (const y of partners.get(x)) if (!used.has(y)) deg++;
      const c = costFn(cur, x);
      if (deg > bestDeg || (deg === bestDeg && c < bestCost)) { best = x; bestDeg = deg; bestCost = c; }
    }
    // 冲突填充：无可用继承边 → 未使用学生中与当前学生代价最低者
    if (best < 0) {
      for (const g of p1) {
        if (used.has(g)) continue;
        const c = costFn(cur, g);
        if (c < bestCost) { best = g; bestCost = c; }
      }
    }
    // 兜底（理论上不会走到）：任意未使用基因
    if (best < 0) {
      for (const g of p1) if (!used.has(g)) { best = g; break; }
    }
    child[k] = best; used.add(best); cur = best;
  }
  return child;
}

/** 公共辅助：构建全局槽位布局（全局统一编码 与 混合策略 的阶段4 共用） */
function buildGlobalSlotLayout(roomConfigs) {
  const numRooms = roomConfigs.length;
  const roomSlotStart = [];
  const slotRoom = [], slotRow = [], slotCol = [];
  const occCount = [];
  let totalSlots = 0;
  for (let ri = 0; ri < numRooms; ri++) {
    const room = roomConfigs[ri];
    roomSlotStart.push(totalSlots);
    occCount.push(room.studentsInRoom);
    for (let r = 0; r < room.rows; r++)
      for (let c = 0; c < room.cols; c++) {
        slotRoom[totalSlots] = ri; slotRow[totalSlots] = r; slotCol[totalSlots] = c;
        totalSlots++;
      }
  }
  // 槽位邻接表：仅同考场内 8 邻域（跨考场无邻接 → 跨考场关联对惩罚天然为 0）
  const OFFS = [[-1,-1],[-1,0],[-1,1],[0,-1],[0,1],[1,-1],[1,0],[1,1]];
  const nbrs = Array.from({ length: totalSlots }, () => []);
  for (let s = 0; s < totalSlots; s++) {
    const room = roomConfigs[slotRoom[s]];
    for (const [dr, dc] of OFFS) {
      const nr = slotRow[s] + dr, nc = slotCol[s] + dc;
      if (nr < 0 || nr >= room.rows || nc < 0 || nc >= room.cols) continue;
      nbrs[s].push(roomSlotStart[slotRoom[s]] + nr * room.cols + nc);
    }
  }
  // 有人槽位（全局顺序：按考场顺序、考场内行优先）
  const occSlots = [];
  for (let ri = 0; ri < numRooms; ri++)
    for (let s = roomSlotStart[ri]; s < roomSlotStart[ri] + occCount[ri]; s++) occSlots.push(s);
  return { roomSlotStart, slotRoom, slotRow, slotCol, occCount, totalSlots, nbrs, occSlots };
}

/** 策略2（全局统一编码）：所有考场拍平为一条全局染色体，考场划分与场内排座联合优化 */
async function optimizeMultiRoomGlobal(roomConfigs, allAssocMatrix, onProgress, options = {}) {
  const startTime = performance.now();
  const N = allAssocMatrix.length;
  const metricMode  = options.metric || 'penalty';
  const saWeighted  = options.saWeighted !== false;
  const algoMode    = options.algorithm || 'saga';
  const saCadence   = options.saCadence === 'every10' ? 'every10' : 'everyGen';
  const popSize       = 40;
  const generations   = Math.max(1, Math.min(200, parseInt(options.generations) || 35));
  const saSteps       = Math.max(10, Math.min(2000, parseInt(options.saSteps) || 80));
  const eliteCount    = 5;
  const crossoverRate = 0.85;
  const mutationRate  = 0.05;
  const saInitTemp    = 10;
  const saCoolingRate = 0.96;
  // auto → OX（全局排列上 OX 保序性强，利于跨考场整体迁移）；亦可强制 PMX / GAX
  const crossType = options.crossType === 'pmx' ? 'pmx'
    : options.crossType === 'gax' ? 'gax' : 'ox';

  const numRooms = roomConfigs.length;

  // ★ 全局策略自动扩量（保证与其他策略可比）：
  //   逐考场方案的总工作量 = 各考场独立跑 generations 代之和，即 numRooms × generations 代
  //   （每代 popSize 个个体评估，单次评估规模 = 考场人数）；全局编码只有一条种群，
  //   若仍只跑 generations 代，总评估量少 numRooms 倍，耗时明显偏短，对比不公平。
  //   故全局代数自动放大 numRooms 倍（SA 总步数随节奏同步放大），使
  //   "总适应度评估次数 × 单次评估规模" 与逐考场方案持平。
  const effGenerations = Math.min(1000, generations * numRooms);

  // ---- 全局槽位布局（与混合策略共用）：槽位 = (考场, 行, 列)；有人槽位 = 各考场前 studentsInRoom 个（行优先） ----
  const { roomSlotStart, slotRoom, slotRow, slotCol, occCount, totalSlots, nbrs, occSlots } =
    buildGlobalSlotLayout(roomConfigs);

  // ---- 基因型 = 长度 N 的学生排列；表现型 = 依序填入有人槽位 ----
  // 交叉/变异作用于基因型：变异交换任意两个学生 → 天然可能跨考场迁移，这正是"整体考虑"的来源
  const decode = (perm) => {
    const ph = new Array(totalSlots).fill(null);
    for (let i = 0; i < N; i++) ph[occSlots[i]] = perm[i];
    return ph;
  };

  const slotStats = (ph) => {
    let penSum = 0, valSum = 0;
    for (let i = 0; i < N; i++) {
      const s = occSlots[i], si = ph[s];
      let pSum = 0, vSum = 0, cnt = 0;
      for (const t of nbrs[s]) {
        const sj = ph[t];
        if (sj === null || sj === undefined) continue;
        const v = allAssocMatrix[si][sj];
        pSum += assocPenalty(v); vSum += v; cnt++;
      }
      if (cnt > 0) { penSum += pSum / cnt; valSum += vSum / cnt; }
    }
    return { penAvg: N > 0 ? penSum / N : 0, avg: N > 0 ? valSum / N : 0 };
  };
  const fitnessOf = (ph) => metricMode === 'avg' ? slotStats(ph).avg : slotStats(ph).penAvg;

  // ★ 强关联统计（与单考场版口径一致）：强关联簇 = 同考场相邻对关联度 ≥70；
  //   强关联学生 = 同考场邻居关联度均值 ≥50
  const STRONG_PAIR = 70, STRONG_STUDENT = 50;
  const countStrongMetrics = (ph) => {
    let clusters = 0, students = 0;
    for (let i = 0; i < N; i++) {
      const s = occSlots[i], si = ph[s];
      let sum = 0, cnt = 0;
      for (const t of nbrs[s]) {
        const sj = ph[t];
        if (sj !== null && sj !== undefined) { sum += allAssocMatrix[si][sj]; cnt++; }
      }
      if (cnt > 0 && sum / cnt >= STRONG_STUDENT) students++;
      const ri = slotRoom[s], room = roomConfigs[ri];
      for (const [dr, dc] of [[0,1],[1,0],[1,1],[1,-1]]) {
        const nr = slotRow[s] + dr, nc = slotCol[s] + dc;
        if (nr < 0 || nr >= room.rows || nc < 0 || nc >= room.cols) continue;
        const sj = ph[roomSlotStart[ri] + nr * room.cols + nc];
        if (sj !== null && sj !== undefined && allAssocMatrix[si][sj] >= STRONG_PAIR) clusters++;
      }
    }
    return { clusters, students };
  };

  // ---- GA 算子（作用于长度 N 的排列） ----
  const randomPerm = () => shuffledIndices(N);
  const tournament = (pop, fits, k) => {
    let bi = Math.floor(Math.random() * popSize);
    for (let i = 1; i < k; i++) {
      const ci = Math.floor(Math.random() * popSize);
      if (fits[ci] < fits[bi]) bi = ci;
    }
    return pop[bi];
  };
  const ox = (p1, p2) => {
    const c = new Array(N);
    const x = Math.floor(Math.random() * N), y = Math.floor(Math.random() * N);
    const lo = Math.min(x, y), hi = Math.max(x, y);
    const seg = new Set();
    for (let i = lo; i <= hi; i++) { c[i] = p1[i]; seg.add(p1[i]); }
    let k = 0;
    for (let i = 0; i < N; i++) {
      const idx = (hi + 1 + i) % N;
      if (c[idx] === undefined) {
        while (seg.has(p2[k])) k++;
        c[idx] = p2[k++];
      }
    }
    return c;
  };
  const pmx = (p1, p2) => {
    const c = p1.slice();
    const x = Math.floor(Math.random() * N), y = Math.floor(Math.random() * N);
    const lo = Math.min(x, y), hi = Math.max(x, y);
    const mapping = new Map();
    for (let i = lo; i <= hi; i++) { mapping.set(p2[i], p1[i]); c[i] = p2[i]; }
    for (let i = 0; i < N; i++) {
      if (i >= lo && i <= hi) continue;
      let v = c[i];
      while (mapping.has(v)) v = mapping.get(v);
      c[i] = v;
    }
    return c;
  };
  // GAX（网格邻接继承交叉）预计算：有人槽位间的网格邻接（位置序位对，布局固定不变）
  const slotToOcc = new Array(totalSlots).fill(-1);
  for (let i = 0; i < N; i++) slotToOcc[occSlots[i]] = i;
  const gaxEdgePairs = [];
  for (let i = 0; i < N; i++) {
    for (const t of nbrs[occSlots[i]]) {
      const j = slotToOcc[t];
      if (j > i) gaxEdgePairs.push([i, j]);
    }
  }
  const gaxCost = (a, b) => assocPenalty(allAssocMatrix[a][b]);
  const gax = (p1, p2) => gaxBuildChild(p1, p2, gaxEdgePairs, gaxCost);
  const cross = crossType === 'pmx' ? pmx : crossType === 'gax' ? gax : ox;
  const mutate = (ind) => {
    const c = ind.slice();
    if (Math.random() < mutationRate) {
      const i = Math.floor(Math.random() * N);
      const j = Math.floor(Math.random() * N);
      [c[i], c[j]] = [c[j], c[i]];
    }
    return c;
  };

  // ---- SA 精炼：加权选择 = 按当前同考场邻域代价挑学生（高代价学生更易被选中迁移） ----
  function saRefine(perm, temp, rate, steps, run) {
    let cur = perm.slice();
    let ph = decode(cur);
    let curF = fitnessOf(ph);
    const startF = curF || 1;
    let best = cur.slice(), bestF = curF;
    for (let step = 1; step <= steps && !cancelFlag; step++) {
      let idx;
      if (saWeighted) {
        let total = 0;
        for (let i = 0; i < N; i++) {
          const s = occSlots[i], si = cur[i];
          let pSum = 0, cnt = 0;
          for (const t of nbrs[s]) {
            const sj = ph[t];
            if (sj === null || sj === undefined) continue;
            pSum += assocPenalty(allAssocMatrix[si][sj]); cnt++;
          }
          total += (cnt > 0 ? pSum / cnt : 0) + 1;
        }
        let r = Math.random() * total;
        idx = 0;
        for (; idx < N - 1; idx++) {
          const s = occSlots[idx], si = cur[idx];
          let pSum = 0, cnt = 0;
          for (const t of nbrs[s]) {
            const sj = ph[t];
            if (sj === null || sj === undefined) continue;
            pSum += assocPenalty(allAssocMatrix[si][sj]); cnt++;
          }
          r -= (cnt > 0 ? pSum / cnt : 0) + 1;
          if (r <= 0) break;
        }
      } else {
        idx = Math.floor(Math.random() * N);
      }
      const j = Math.floor(Math.random() * N);
      if (j !== idx) {
        [cur[idx], cur[j]] = [cur[j], cur[idx]];
        const nph = decode(cur);
        const nf = fitnessOf(nph);
        if (nf < curF || Math.random() < Math.exp((curF - nf) / Math.max(1e-9, temp))) {
          curF = nf; ph = nph;
          if (nf < bestF) { bestF = nf; best = cur.slice(); }
        } else {
          [cur[idx], cur[j]] = [cur[j], cur[idx]]; // 回退
        }
      }
      temp *= rate;
      if (run) run.samples.push({ step, ratio: curF / startF, penAvg: curF });
    }
    return { perm: best, f: bestF };
  }

  // ---- 主循环（结构对齐 optimizeSeating：精英保留 + 锦标赛 + 交叉/变异 + SA 精炼） ----
  let pop = [];
  for (let i = 0; i < popSize; i++) pop.push(randomPerm());
  let bestOverall = null, bestOverallF = Infinity;
  const gaGenAvgs = [], gaGenRecords = [], saRuns = [];
  let saRunId = 0;
  // ★ 隔代记录间隔（像 SA 采样）：控制记录条数约 30 条，末代必记
  const gaRecEvery = Math.max(1, Math.round(effGenerations / 30));

  if (algoMode === 'sa') {
    // 纯 SA：随机初始解直接精炼（总步数与逐考场方案的评估总量大致相当）
    const totalSteps = popSize * effGenerations;
    const run = { id: saRunId++, totalSteps, samples: [] };
    saRuns.push(run);
    const r = saRefine(randomPerm(), saInitTemp, saCoolingRate, totalSteps, run);
    bestOverall = r.perm; bestOverallF = r.f;
  } else {
    for (let gen = 0; gen < effGenerations; gen++) {
      if (cancelFlag) break;
      const fits = new Array(popSize);
      for (let i = 0; i < popSize; i++) fits[i] = fitnessOf(decode(pop[i]));

      let mi = 0;
      for (let i = 1; i < popSize; i++) if (fits[i] < fits[mi]) mi = i;
      if (fits[mi] < bestOverallF) { bestOverallF = fits[mi]; bestOverall = [...pop[mi]]; }

      // 隔代记录（像 SA 采样），口径与单考场版一致
      if (gen % gaRecEvery === 0 || gen === effGenerations - 1) {
        gaGenAvgs.push(fits.reduce((s, v) => s + v, 0) / fits.length);
        const genBestPh = decode(pop[mi]);
        const genStrong = countStrongMetrics(genBestPh);
        let popPenSum = 0;
        for (let i = 0; i < popSize; i++) popPenSum += slotStats(decode(pop[i])).penAvg;
        gaGenRecords.push({
          gen: gen + 1,
          avg: gaGenAvgs[gaGenAvgs.length - 1],
          bestF: fits[mi],
          penAvg: slotStats(genBestPh).penAvg,
          penAvgPop: popPenSum / popSize,
          strongClusters: genStrong.clusters,
          strongStudents: genStrong.students,
        });
      }

      // 进化
      const ranked = Array.from({ length: popSize }, (_, i) => ({ ind: pop[i], fit: fits[i] }));
      ranked.sort((a, b) => a.fit - b.fit);
      const newPop = [];
      for (let i = 0; i < eliteCount; i++) newPop.push([...ranked[i].ind]);
      while (newPop.length < popSize) {
        const p1 = tournament(pop, fits, 3);
        const p2 = tournament(pop, fits, 3);
        if (Math.random() < crossoverRate) {
          const children = [cross(p1, p2), cross(p2, p1)];
          newPop.push(mutate(children[0]));
          if (newPop.length < popSize) newPop.push(mutate(children[1]));
        } else {
          newPop.push(mutate(p1));
        }
      }
      pop = newPop.slice(0, popSize);

      // SA 精炼节奏（与 optimizeSeating 相同：everyGen 每代摊薄 / every10 集中）
      if (algoMode === 'saga' && bestOverall) {
        if (saCadence === 'everyGen') {
          const stepsPerGen = Math.max(1, Math.round(saSteps / 10));
          const progress = gen / Math.max(1, effGenerations);
          const genTemp = Math.max(0.05, saInitTemp * Math.pow(saCoolingRate, Math.round(progress * 80)));
          const genRate = Math.pow(0.3, 1 / stepsPerGen);
          const run = { id: saRunId++, totalSteps: stepsPerGen, samples: [] };
          saRuns.push(run);
          const ref = saRefine(bestOverall, genTemp, genRate, stepsPerGen, run);
          if (ref.f < bestOverallF) { bestOverall = ref.perm; bestOverallF = ref.f; }
          pop[0] = [...bestOverall];
        } else if (gen > 0 && gen % 10 === 0) {
          const run = { id: saRunId++, totalSteps: saSteps, samples: [] };
          saRuns.push(run);
          const ref = saRefine(bestOverall, saInitTemp, saCoolingRate, saSteps, run);
          if (ref.f < bestOverallF) { bestOverall = ref.perm; bestOverallF = ref.f; }
          pop[0] = [...bestOverall];
        }
      }

      if (onProgress) onProgress({ gen: gen + 1, total: effGenerations, bestF: bestOverallF });
      await sleep(0);
    }

    // 最终 SA 精炼
    if (algoMode === 'saga' && bestOverall && !cancelFlag) {
      const finalSteps = saCadence === 'everyGen' ? Math.max(1, Math.round(saSteps / 10)) : saSteps;
      const run = { id: saRunId++, totalSteps: finalSteps, samples: [] };
      saRuns.push(run);
      const final = saRefine(bestOverall, 8, 0.96, finalSteps, run);
      if (final.f < bestOverallF) { bestOverall = final.perm; bestOverallF = final.f; }
    }
  }

  // ---- 按槽位拆回各考场，输出与 optimizeMultiRoom 同构的结果 ----
  const gElapsed = (performance.now() - startTime) / 1000;
  const bestPh = decode(bestOverall);
  const results = [];
  for (let ri = 0; ri < numRooms; ri++) {
    const room = roomConfigs[ri];
    const s0 = roomSlotStart[ri], s1 = s0 + occCount[ri];
    const localList = [];
    for (let s = s0; s < s1; s++)
      if (bestPh[s] !== null && bestPh[s] !== undefined) localList.push(bestPh[s]);
    const localOf = new Map(localList.map((g, i) => [g, i]));
    const seatMap = Array.from({ length: room.rows }, () => Array(room.cols).fill(null));
    for (let s = s0; s < s1; s++) {
      const g = bestPh[s];
      if (g === null || g === undefined) continue;
      const lp = s - s0;
      seatMap[Math.floor(lp / room.cols)][lp % room.cols] = localOf.get(g);
    }
    // 该考场内的统计（用全局矩阵）
    let penSum = 0, valSum = 0;
    for (let s = s0; s < s1; s++) {
      const si = bestPh[s];
      if (si === null || si === undefined) continue;
      let pSum = 0, vSum = 0, cnt = 0;
      for (const t of nbrs[s]) {
        const sj = bestPh[t];
        if (sj === null || sj === undefined) continue;
        const v = allAssocMatrix[si][sj];
        pSum += assocPenalty(v); vSum += v; cnt++;
      }
      if (cnt > 0) { penSum += pSum / cnt; valSum += vSum / cnt; }
    }
    const cntStudents = occCount[ri];
    results.push({
      roomIndex: ri,
      roomName: room.name || `考场${ri + 1}`,
      rows: room.rows, cols: room.cols,
      globalIndices: localList,
      seatMap,
      individual: localList,
      fitness: cntStudents ? penSum / cntStudents : 0,
      assocAvg: cntStudents ? valSum / cntStudents : 0,
      penAvg: cntStudents ? penSum / cntStudents : 0,
      elapsed: parseFloat((gElapsed / numRooms).toFixed(2)),
      // 全局运行记录挂在第一个考场结果上（渲染表按代取均值，cnt=1 即全局值）
      gaGenAvgs: ri === 0 ? gaGenAvgs : [],
      gaGenRecords: ri === 0 ? gaGenRecords : [],
      saRuns: ri === 0 ? saRuns : [],
      strategy: 'global',
    });
  }
  return results;
}

/** 策略5（混合策略·分层流水线）：
 *  阶段1 图划分（切断高关联边，代价≈0）
 *  → 阶段2 各考场独立 SA-GA（0.5× 代数，场内排座到位，记录墙钟耗时 t2）
 *  → 阶段3 跨考场交换高压学生 + 轻量复优（0.2× 代数）
 *  → 阶段4 全局精修：以阶段2/3 最优解为种子热启动（0号个体），其余个体为种子+扰动；
 *    变异偏向"跨考场迁移交换"；时间预算 = t2/0.5 − 已耗时（与其他策略总耗时自动持平） */
async function optimizeMultiRoomHybrid(roomConfigs, allAssocMatrix, onProgress, options = {}) {
  const startTime = performance.now();
  const numRooms = roomConfigs.length;
  const N = allAssocMatrix.length;
  const metricMode = options.metric || 'penalty';
  const saWeighted = options.saWeighted !== false;
  const algoMode    = options.algorithm || 'saga';
  const saCadence   = options.saCadence === 'every10' ? 'every10' : 'everyGen';
  const popSize       = 40;
  const generations   = Math.max(1, Math.min(200, parseInt(options.generations) || 35));
  const saSteps       = Math.max(10, Math.min(2000, parseInt(options.saSteps) || 80));
  const eliteCount    = 5;
  const crossoverRate = 0.85;
  const saInitTemp    = 10;
  const saCoolingRate = 0.96;
  const crossType = options.crossType === 'pmx' ? 'pmx'
    : options.crossType === 'gax' ? 'gax' : 'ox';

  // ---- 阶段1：图划分（切断高关联边） ----
  if (onProgress) onProgress({ label: '混合阶段1/4 图划分...', phase: 'optimizing' });
  await sleep(0);
  const sizes = roomConfigs.map(r => r.studentsInRoom);
  let groups = partitionGroupsGraph(N, sizes, allAssocMatrix);

  // ---- 阶段2：各考场独立 SA-GA（0.5× 代数），记录墙钟耗时用于时间预算 ----
  let results = [];
  const phase2Start = performance.now();
  {
    const phase2Opts = { ...options, generations: Math.max(1, Math.round(generations * 0.5)) };
    for (let ri = 0; ri < numRooms && !cancelFlag; ri++) {
      const label = `混合阶段2/4 考场 ${ri + 1}/${numRooms}`;
      if (onProgress) onProgress({ label, phase: 'optimizing' });
      const r = await optimizeRoomGroup(groups[ri], roomConfigs[ri], allAssocMatrix, phase2Opts, (p) => {
        if (onProgress && p.gen !== undefined)
          onProgress({ label, gen: p.gen, genTotal: p.total, bestF: p.bestF });
      });
      if (r) results.push(r);
      await sleep(0);
    }
  }
  const t2 = performance.now() - phase2Start;
  if (cancelFlag || results.length === 0) return results;

  // ---- 阶段3：跨考场交换高压学生 + 轻量复优（0.2× 代数） ----
  {
    if (onProgress) onProgress({ label: '混合阶段3/4 跨考场交换高压学生...', phase: 'swapping' });
    await sleep(0);
    groups = crossRoomSwapGroups(groups.map(g => g.slice()), allAssocMatrix);
    const phase3Opts = { ...options, generations: Math.max(1, Math.round(generations * 0.2)) };
    const phase3Results = [];
    for (let ri = 0; ri < numRooms && !cancelFlag; ri++) {
      const label = `混合阶段3/4 考场 ${ri + 1}/${numRooms}`;
      if (onProgress) onProgress({ label, phase: 'optimizing' });
      const r = await optimizeRoomGroup(groups[ri], roomConfigs[ri], allAssocMatrix, phase3Opts, (p) => {
        if (onProgress && p.gen !== undefined)
          onProgress({ label, gen: p.gen, genTotal: p.total, bestF: p.bestF });
      });
      if (r) phase3Results.push(r);
      await sleep(0);
    }
    if (phase3Results.length === numRooms) results = phase3Results;
  }
  if (cancelFlag) return results;

  // ---- 阶段4：全局精修（热启动 + 迁移偏向变异，墙钟预算） ----
  const { roomSlotStart, slotRoom, slotRow, slotCol, occCount, totalSlots, nbrs, occSlots } =
    buildGlobalSlotLayout(roomConfigs);

  const decode = (perm) => {
    const ph = new Array(totalSlots).fill(null);
    for (let i = 0; i < N; i++) ph[occSlots[i]] = perm[i];
    return ph;
  };
  const slotStats = (ph) => {
    let penSum = 0, valSum = 0;
    for (let i = 0; i < N; i++) {
      const s = occSlots[i], si = ph[s];
      let pSum = 0, vSum = 0, cnt = 0;
      for (const t of nbrs[s]) {
        const sj = ph[t];
        if (sj === null || sj === undefined) continue;
        const v = allAssocMatrix[si][sj];
        pSum += assocPenalty(v); vSum += v; cnt++;
      }
      if (cnt > 0) { penSum += pSum / cnt; valSum += vSum / cnt; }
    }
    return { penAvg: N > 0 ? penSum / N : 0, avg: N > 0 ? valSum / N : 0 };
  };
  const fitnessOf = (ph) => metricMode === 'avg' ? slotStats(ph).avg : slotStats(ph).penAvg;

  const STRONG_PAIR = 70, STRONG_STUDENT = 50;
  const countStrongMetrics = (ph) => {
    let clusters = 0, students = 0;
    for (let i = 0; i < N; i++) {
      const s = occSlots[i], si = ph[s];
      let sum = 0, cnt = 0;
      for (const t of nbrs[s]) {
        const sj = ph[t];
        if (sj !== null && sj !== undefined) { sum += allAssocMatrix[si][sj]; cnt++; }
      }
      if (cnt > 0 && sum / cnt >= STRONG_STUDENT) students++;
      const ri = slotRoom[s], room = roomConfigs[ri];
      for (const [dr, dc] of [[0,1],[1,0],[1,1],[1,-1]]) {
        const nr = slotRow[s] + dr, nc = slotCol[s] + dc;
        if (nr < 0 || nr >= room.rows || nc < 0 || nc >= room.cols) continue;
        const sj = ph[roomSlotStart[ri] + nr * room.cols + nc];
        if (sj !== null && sj !== undefined && allAssocMatrix[si][sj] >= STRONG_PAIR) clusters++;
      }
    }
    return { clusters, students };
  };

  // ★ 热启动种子：把阶段2/3 最优座位直接编码成全局染色体
  //   （seed[occSlots 序位] = 全局学生索引；有人槽位与 seatMap 的行优先顺序一一对应）
  const seed = new Array(N);
  let oi = 0;
  for (let ri = 0; ri < numRooms; ri++) {
    const r = results[ri], room = roomConfigs[ri];
    for (let row = 0; row < room.rows; row++)
      for (let c = 0; c < room.cols; c++) {
        const v = r.seatMap[row][c];
        if (v === null || v === undefined) continue;
        seed[oi++] = r.globalIndices[v];
      }
  }

  // 种子扰动变体（0号个体 = 纯种子，其余 = 少量随机交换）
  const perturb = (base, nSwaps) => {
    const c = base.slice();
    for (let k = 0; k < nSwaps; k++) {
      const i = Math.floor(Math.random() * N), j = Math.floor(Math.random() * N);
      [c[i], c[j]] = [c[j], c[i]];
    }
    return c;
  };

  // 迁移变异所需：有人槽位序位 → 考场映射 + 各考场槽位区间（occSlots 按考场连续，可 O(1) 定位）
  const occRoomOf = new Array(N);
  const occRoomStart = [], occRoomCount = [];
  {
    let p = 0;
    for (let ri = 0; ri < numRooms; ri++) {
      occRoomStart.push(p);
      occRoomCount.push(occCount[ri]);
      for (let k = 0; k < occCount[ri]; k++) occRoomOf[p++] = ri;
    }
  }
  const pickOtherRoom = (myRoom) => {
    const others = [];
    for (let ri = 0; ri < numRooms; ri++) if (ri !== myRoom && occCount[ri] > 0) others.push(ri);
    if (others.length === 0) return -1;
    return others[Math.floor(Math.random() * others.length)];
  };
  // 按当前邻域代价加权挑选位置（高代价学生优先被迁移）
  const weightedPickPos = (perm, ph) => {
    let total = 0;
    const costs = new Array(N);
    for (let i = 0; i < N; i++) {
      const s = occSlots[i], si = perm[i];
      let pSum = 0, cnt = 0;
      for (const t of nbrs[s]) {
        const sj = ph[t];
        if (sj === null || sj === undefined) continue;
        pSum += assocPenalty(allAssocMatrix[si][sj]); cnt++;
      }
      const v = (cnt > 0 ? pSum / cnt : 0) + 1;
      costs[i] = v; total += v;
    }
    let r = Math.random() * total;
    let idx = 0;
    for (; idx < N - 1; idx++) { r -= costs[idx]; if (r <= 0) break; }
    return idx;
  };

  // ★ 迁移偏向变异：i 按邻域代价加权挑选（高代价学生优先），j 强制来自其他考场
  //   （场内交换阶段2已做好，全局阶段唯一仍有增益的操作就是跨考场迁移）
  const mutateMigrate = (perm, ph) => {
    const c = perm.slice();
    const i = saWeighted ? weightedPickPos(perm, ph) : Math.floor(Math.random() * N);
    const rt = pickOtherRoom(occRoomOf[i]);
    if (rt < 0) return c;
    const j = occRoomStart[rt] + Math.floor(Math.random() * occRoomCount[rt]);
    if (j !== i) [c[i], c[j]] = [c[j], c[i]];
    return c;
  };
  // 阶段4 变异：80% 迁移交换，20% 保底普通随机交换
  const mutatePhase4 = (perm) => {
    if (Math.random() < 0.8) return mutateMigrate(perm, decode(perm));
    const c = perm.slice();
    if (Math.random() < 0.3) {
      const i = Math.floor(Math.random() * N), j = Math.floor(Math.random() * N);
      [c[i], c[j]] = [c[j], c[i]];
    }
    return c;
  };

  const tournament = (pop, fits, k) => {
    let bi = Math.floor(Math.random() * popSize);
    for (let i = 1; i < k; i++) {
      const ci = Math.floor(Math.random() * popSize);
      if (fits[ci] < fits[bi]) bi = ci;
    }
    return pop[bi];
  };
  const ox = (p1, p2) => {
    const c = new Array(N);
    const x = Math.floor(Math.random() * N), y = Math.floor(Math.random() * N);
    const lo = Math.min(x, y), hi = Math.max(x, y);
    const seg = new Set();
    for (let i = lo; i <= hi; i++) { c[i] = p1[i]; seg.add(p1[i]); }
    let k = 0;
    for (let i = 0; i < N; i++) {
      const idx = (hi + 1 + i) % N;
      if (c[idx] === undefined) {
        while (seg.has(p2[k])) k++;
        c[idx] = p2[k++];
      }
    }
    return c;
  };
  const pmx = (p1, p2) => {
    const c = p1.slice();
    const x = Math.floor(Math.random() * N), y = Math.floor(Math.random() * N);
    const lo = Math.min(x, y), hi = Math.max(x, y);
    const mapping = new Map();
    for (let i = lo; i <= hi; i++) { mapping.set(p2[i], p1[i]); c[i] = p2[i]; }
    for (let i = 0; i < N; i++) {
      if (i >= lo && i <= hi) continue;
      let v = c[i];
      while (mapping.has(v)) v = mapping.get(v);
      c[i] = v;
    }
    return c;
  };
  // GAX（网格邻接继承交叉）预计算：有人槽位间的网格邻接（位置序位对，布局固定不变）
  const slotToOcc = new Array(totalSlots).fill(-1);
  for (let i = 0; i < N; i++) slotToOcc[occSlots[i]] = i;
  const gaxEdgePairs = [];
  for (let i = 0; i < N; i++) {
    for (const t of nbrs[occSlots[i]]) {
      const j = slotToOcc[t];
      if (j > i) gaxEdgePairs.push([i, j]);
    }
  }
  const gaxCost = (a, b) => assocPenalty(allAssocMatrix[a][b]);
  const gax = (p1, p2) => gaxBuildChild(p1, p2, gaxEdgePairs, gaxCost);
  const cross = crossType === 'pmx' ? pmx : crossType === 'gax' ? gax : ox;

  // SA 精炼（迁移偏向版）：加权挑选 idx，j 强制来自其他考场
  function saRefineMigrate(perm, temp, rate, steps, run) {
    let cur = perm.slice();
    let ph = decode(cur);
    let curF = fitnessOf(ph);
    const startF = curF || 1;
    let best = cur.slice(), bestF = curF;
    for (let step = 1; step <= steps && !cancelFlag; step++) {
      const idx = saWeighted ? weightedPickPos(cur, ph) : Math.floor(Math.random() * N);
      const rt = pickOtherRoom(occRoomOf[idx]);
      let j;
      if (rt < 0) j = Math.floor(Math.random() * N);
      else j = occRoomStart[rt] + Math.floor(Math.random() * occRoomCount[rt]);
      if (j !== idx && j !== undefined) {
        [cur[idx], cur[j]] = [cur[j], cur[idx]];
        const nph = decode(cur);
        const nf = fitnessOf(nph);
        if (nf < curF || Math.random() < Math.exp((curF - nf) / Math.max(1e-9, temp))) {
          curF = nf; ph = nph;
          if (nf < bestF) { bestF = nf; best = cur.slice(); }
        } else {
          [cur[idx], cur[j]] = [cur[j], cur[idx]]; // 回退
        }
      }
      temp *= rate;
      if (run) run.samples.push({ step, ratio: curF / startF, penAvg: curF });
    }
    return { perm: best, f: bestF };
  }

  // ---- 阶段4 GA 主循环：初始种群 = 种子 + 扰动变体 ----
  let pop = [seed.slice()];
  for (let i = 1; i < popSize; i++) pop.push(perturb(seed, 2 + Math.floor(Math.random() * 8)));
  let bestOverall = seed.slice(), bestOverallF = fitnessOf(decode(seed));
  const gaGenAvgs = [], gaGenRecords = [], saRuns = [];
  let saRunId = 0;
  // ★ 隔代记录间隔（像 SA 采样）：控制记录条数约 30 条，末代必记
  const gaRecEvery = Math.max(1, Math.round(maxGens / 30));

  // ★ 时间预算：T_est ≈ 阶段2耗时 ÷ 0.5（其他策略同等规模的总耗时估计），
  //   阶段4 跑到总耗时接近 T_est 为止（设最少/最多代数护栏）
  const ph4Start = performance.now();
  const budgetMs = Math.max(500, t2 / 0.5 - (ph4Start - startTime));
  const minGens = 5;
  const maxGens = Math.min(1000, Math.max(minGens, Math.round(generations * numRooms)));

  const phase4Label = '混合阶段4/4 全局精修';
  if (algoMode === 'sa') {
    // 纯 SA：直接从种子精修（总步数与 GA 路径的评估总量大致相当）
    const totalSteps = Math.max(minGens, Math.round(popSize * generations * numRooms * 0.3));
    const run = { id: saRunId++, totalSteps, samples: [] };
    saRuns.push(run);
    const r = saRefineMigrate(seed, saInitTemp, saCoolingRate, totalSteps, run);
    bestOverall = r.perm; bestOverallF = r.f;
    if (onProgress) onProgress({ label: phase4Label, gen: totalSteps, total: totalSteps, bestF: bestOverallF });
  } else {
    for (let gen = 0; gen < maxGens; gen++) {
      if (cancelFlag) break;
      if (gen >= minGens && performance.now() - ph4Start >= budgetMs) break;

      const fits = new Array(popSize);
      for (let i = 0; i < popSize; i++) fits[i] = fitnessOf(decode(pop[i]));

      let mi = 0;
      for (let i = 1; i < popSize; i++) if (fits[i] < fits[mi]) mi = i;
      if (fits[mi] < bestOverallF) { bestOverallF = fits[mi]; bestOverall = [...pop[mi]]; }

      // 隔代记录（像 SA 采样）
      if (gen % gaRecEvery === 0 || gen === maxGens - 1) {
        gaGenAvgs.push(fits.reduce((s, v) => s + v, 0) / fits.length);
        const genBestPh = decode(pop[mi]);
        const genStrong = countStrongMetrics(genBestPh);
        let popPenSum = 0;
        for (let i = 0; i < popSize; i++) popPenSum += slotStats(decode(pop[i])).penAvg;
        gaGenRecords.push({
          gen: gen + 1,
          avg: gaGenAvgs[gaGenAvgs.length - 1],
          bestF: fits[mi],
          penAvg: slotStats(genBestPh).penAvg,
          penAvgPop: popPenSum / popSize,
          strongClusters: genStrong.clusters,
          strongStudents: genStrong.students,
        });
      }

      // 进化（精英保留 + 锦标赛 + 交叉/迁移偏向变异）
      const ranked = Array.from({ length: popSize }, (_, i) => ({ ind: pop[i], fit: fits[i] }));
      ranked.sort((a, b) => a.fit - b.fit);
      const newPop = [];
      for (let i = 0; i < eliteCount; i++) newPop.push([...ranked[i].ind]);
      while (newPop.length < popSize) {
        const p1 = tournament(pop, fits, 3);
        const p2 = tournament(pop, fits, 3);
        if (Math.random() < crossoverRate) {
          const children = [cross(p1, p2), cross(p2, p1)];
          newPop.push(mutatePhase4(children[0]));
          if (newPop.length < popSize) newPop.push(mutatePhase4(children[1]));
        } else {
          newPop.push(mutatePhase4(p1));
        }
      }
      pop = newPop.slice(0, popSize);

      // SA 精炼节奏（与单考场版一致：everyGen 每代摊薄 / every10 每10代集中）
      if (algoMode === 'saga' && bestOverall) {
        if (saCadence === 'everyGen') {
          const stepsPerGen = Math.max(1, Math.round(saSteps / 10));
          const progress = gen / Math.max(1, maxGens);
          const genTemp = Math.max(0.05, saInitTemp * Math.pow(saCoolingRate, Math.round(progress * 80)));
          const genRate = Math.pow(0.3, 1 / stepsPerGen);
          const run = { id: saRunId++, totalSteps: stepsPerGen, samples: [] };
          saRuns.push(run);
          const ref = saRefineMigrate(bestOverall, genTemp, genRate, stepsPerGen, run);
          if (ref.f < bestOverallF) { bestOverall = ref.perm; bestOverallF = ref.f; }
          pop[0] = [...bestOverall];
        } else if (gen > 0 && gen % 10 === 0) {
          const run = { id: saRunId++, totalSteps: saSteps, samples: [] };
          saRuns.push(run);
          const ref = saRefineMigrate(bestOverall, saInitTemp, saCoolingRate, saSteps, run);
          if (ref.f < bestOverallF) { bestOverall = ref.perm; bestOverallF = ref.f; }
          pop[0] = [...bestOverall];
        }
      }

      if (onProgress) onProgress({ label: phase4Label, gen: gen + 1, total: maxGens, bestF: bestOverallF });
      await sleep(0);
    }

    // 最终 SA 精炼
    if (algoMode === 'saga' && bestOverall && !cancelFlag) {
      const finalSteps = saCadence === 'everyGen' ? Math.max(1, Math.round(saSteps / 10)) : saSteps;
      const run = { id: saRunId++, totalSteps: finalSteps, samples: [] };
      saRuns.push(run);
      const final = saRefineMigrate(bestOverall, 8, 0.96, finalSteps, run);
      if (final.f < bestOverallF) { bestOverall = final.perm; bestOverallF = final.f; }
    }
  }

  // ---- 按槽位拆回各考场，输出与其他策略同构的结果 ----
  const gElapsed = (performance.now() - startTime) / 1000;
  const bestPh = decode(bestOverall);
  const finalResults = [];
  for (let ri = 0; ri < numRooms; ri++) {
    const room = roomConfigs[ri];
    const s0 = roomSlotStart[ri], s1 = s0 + occCount[ri];
    const localList = [];
    for (let s = s0; s < s1; s++)
      if (bestPh[s] !== null && bestPh[s] !== undefined) localList.push(bestPh[s]);
    const localOf = new Map(localList.map((g, i) => [g, i]));
    const seatMap = Array.from({ length: room.rows }, () => Array(room.cols).fill(null));
    for (let s = s0; s < s1; s++) {
      const g = bestPh[s];
      if (g === null || g === undefined) continue;
      const lp = s - s0;
      seatMap[Math.floor(lp / room.cols)][lp % room.cols] = localOf.get(g);
    }
    // 该考场内的统计（用全局矩阵）
    let penSum = 0, valSum = 0;
    for (let s = s0; s < s1; s++) {
      const si = bestPh[s];
      if (si === null || si === undefined) continue;
      let pSum = 0, vSum = 0, cnt = 0;
      for (const t of nbrs[s]) {
        const sj = bestPh[t];
        if (sj === null || sj === undefined) continue;
        const v = allAssocMatrix[si][sj];
        pSum += assocPenalty(v); vSum += v; cnt++;
      }
      if (cnt > 0) { penSum += pSum / cnt; valSum += vSum / cnt; }
    }
    const cntStudents = occCount[ri];
    finalResults.push({
      roomIndex: ri,
      roomName: room.name || `考场${ri + 1}`,
      rows: room.rows, cols: room.cols,
      globalIndices: localList,
      seatMap,
      individual: localList,
      fitness: cntStudents ? penSum / cntStudents : 0,
      assocAvg: cntStudents ? valSum / cntStudents : 0,
      penAvg: cntStudents ? penSum / cntStudents : 0,
      elapsed: parseFloat((gElapsed / numRooms).toFixed(2)),
      // 全局运行记录挂在第一个考场结果上（渲染表按代取均值，cnt=1 即全局值）
      gaGenAvgs: ri === 0 ? gaGenAvgs : [],
      gaGenRecords: ri === 0 ? gaGenRecords : [],
      saRuns: ri === 0 ? saRuns : [],
      strategy: 'hybrid',
    });
  }
  return finalResults;
}

// ==================================================================
//  工具函数
// ==================================================================
function downloadCSV(content, filename) {
  const BOM = '\uFEFF';
  const blob = new Blob([BOM + content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click();
  document.body.removeChild(a); URL.revokeObjectURL(url);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ==================================================================
//  演示页事件绑定
// ==================================================================
// ★ 均匀程度滑块：实时更新显示值（仅影响下一次生成）
inputUniform.addEventListener('input', () => {
  uniformValEl.textContent = inputUniform.value;
});
// ★ 变异强度滑块：实时更新显示值（区域感知强变异模式使用）
inputMutationStrength.addEventListener('input', () => {
  mutationStrengthValEl.textContent = inputMutationStrength.value;
});
btnGenAssoc.addEventListener('click', generateAssociations);
btnRunRandom.addEventListener('click', () => {
  if (isOptimizing) return;
  runRandomSeat();
});
btnRunSaga.addEventListener('click', () => {
  if (isOptimizing) { cancelFlag = true; demoStatus.textContent = '取消中...'; return; }
  runSAGA();
});
btnExportAssoc.addEventListener('click', exportAssociations);
btnExportSeat.addEventListener('click', exportSeating);
btnExportRunRecords.addEventListener('click', exportRunRecords);

// 参数变化：若已有数据则重置，避免旧矩阵/座位与新参数不匹配
[inputNumStudents, inputNumRooms, inputRows, inputCols].forEach(inp => {
  inp.addEventListener('change', () => {
    const cfg = getDemoConfig();
    if (inputNumStudents.value != cfg.numStudents) inputNumStudents.value = cfg.numStudents;
    if (inputNumRooms.value != cfg.numRooms) inputNumRooms.value = cfg.numRooms;
    if (inputRows.value != cfg.rows) inputRows.value = cfg.rows;
    if (inputCols.value != cfg.cols) inputCols.value = cfg.cols;

    if (assocMatrix) {
      // 已有数据时提示重新生成
      assocMatrix = null;
      roomSeatMaps = [];
      lastMethod = '';
      btnRunRandom.disabled = true;
      btnRunSaga.disabled = true;
      btnExportAssoc.disabled = true;
      btnExportSeat.disabled = true;
      lastRunRecord = null;
      btnExportRunRecords.disabled = true;
      demoStatus.textContent = '参数已变更，请重新生成关联度矩阵';
      initStudents(cfg.numStudents);
      renderRooms();
      updateStats();
    } else {
      renderRooms();
    }
  });
});

// 演示页初始化
initStudents(getDemoConfig().numStudents);
renderRooms();
