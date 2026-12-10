// 临时测试脚本：验证 optimizeMultiRoom 多考场 SA-GA 的行为
const fs = require('fs');
const path = require('path');

// ---- 最小 DOM 桩 ----
function makeEl() {
  return {
    innerHTML: '', textContent: '', disabled: false, value: '40',
    style: {}, dataset: {}, className: '',
    addEventListener() {}, appendChild() {}, querySelectorAll() { return []; },
    classList: { add() {}, remove() {} },
  };
}
const idMap = {};
['btnGenAssoc','btnSagaSeat','btnRandomSeat','btnExportAssoc','btnExportSeat',
 'roomsContainer','overallAvg','minAvg','maxAvg','demoStatus',
 'inputNumStudents','inputNumRooms','inputRows','inputCols'].forEach(id => idMap[id] = makeEl());

global.performance = { now: () => Date.now() };
global.document = {
  getElementById: (id) => idMap[id] || makeEl(),
  createElement: () => makeEl(),
  body: { appendChild() {}, removeChild() {} },
};
global.window = global;

// 固定种子 PRNG
let seed = 20260813;
function rnd() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }
Math.random = rnd;

const src = fs.readFileSync(path.join(__dirname, 'demo.js'), 'utf8');
eval(src);

// ===== 测试 1：不满考场（N < rows*cols）时 posNeighbors 是否越界 =====
function testOOB() {
  const N = 14, rows = 8, cols = 5;
  const OFFSETS = [[-1,-1],[-1,0],[-1,1],[0,-1],[0,1],[1,-1],[1,0],[1,1]];
  let oob = 0;
  for (let pos = 0; pos < N; pos++) {
    const r = Math.floor(pos / cols), c = pos % cols;
    for (const [dr, dc] of OFFSETS) {
      const nr = r + dr, nc = c + dc;
      if (nr >= 0 && nr < rows && nc >= 0 && nc < cols) {
        const nb = nr * cols + nc;
        if (nb >= N) { if (oob < 6) console.log(`[OOB] pos ${pos} -> 邻居 ${nb} 越界(>=N=${N})`); oob++; }
      }
    }
  }
  console.log(`测试1 越界邻居总数: ${oob}`);
}

// ===== 测试 2：不满考场整体跑 SA-GA =====
async function testPartialRoom() {
  const matrix = Array.from({ length: 14 }, () => Array(14).fill(0));
  for (let i = 0; i < 14; i++) for (let j = i + 1; j < 14; j++) {
    const v = Math.floor(Math.random() * 101);
    matrix[i][j] = v; matrix[j][i] = v;
  }
  try {
    const r = await optimizeSeating({ numStudents: 14, cols: 5, rows: 8, assocMatrix: matrix });
    console.log(`测试2 不满考场 SA-GA 结果: fitness=${r.fitness}`);
  } catch (e) {
    console.log(`测试2 不满考场 SA-GA 异常: ${e.message}`);
  }
}

// ===== 测试 3：满考场多考场（120人 / 3考场 / 8x5），对比各考场均值 =====
async function testFullRooms() {
  const N = 120, rooms = 3, rows = 8, cols = 5;
  const matrix = Array.from({ length: N }, () => Array(N).fill(0));
  for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) {
    const v = Math.floor(Math.random() * 101);
    matrix[i][j] = v; matrix[j][i] = v;
  }
  const sizes = [40, 40, 40];
  const roomConfigs = sizes.map((n, i) => ({ name: `考场${i+1}`, rows, cols, studentsInRoom: n }));
  const results = await optimizeMultiRoom(roomConfigs, matrix, null, [], N);
  results.forEach(r => console.log(`测试3 考场${r.roomIndex+1}: fitness=${r.fitness.toFixed(2)}`));
}

// ===== 测试 4：不满考场多考场（40人 / 3考场 / 8x5），各考场均值 =====
async function testPartialRooms() {
  const N = 40, rooms = 3, rows = 8, cols = 5;
  const matrix = Array.from({ length: N }, () => Array(N).fill(0));
  for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) {
    const v = Math.floor(Math.random() * 101);
    matrix[i][j] = v; matrix[j][i] = v;
  }
  const sizes = [14, 13, 13];
  const roomConfigs = sizes.map((n, i) => ({ name: `考场${i+1}`, rows, cols, studentsInRoom: n }));
  try {
    const results = await optimizeMultiRoom(roomConfigs, matrix, null, [], N);
    results.forEach(r => console.log(`测试4 考场${r.roomIndex+1}: fitness=${r.fitness.toFixed(2)}`));
  } catch (e) {
    console.log(`测试4 不满多考场异常: ${e.message}`);
  }
}

testOOB();
testPartialRoom().then(() => testFullRooms()).then(() => testPartialRooms());
