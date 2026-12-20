/* 自动测试：node core.test.js
   直接从 index.html 里切出 CORE 段跑，不依赖浏览器。

   测试分两层：
   1) 引擎测试 —— 用下面这份合成的 TEST_PLAN，跟仓库里带不带真方案无关。
      跑完 tools/strip-builtin.js strip 把真方案抽掉之后，这一层照样全过。
   2) 方案测试 —— 只有 index.html 里还带着完整方案时才跑；
      方案被抽掉时自动跳过并打印跳过条数。
*/
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, 'index.html');
const html = fs.readFileSync(file, 'utf8');
const s = html.indexOf('var STATUS_LABEL');
const e = html.indexOf('CORE END');
if (s < 0 || e < 0) throw new Error('CORE 标记没找到，检查 index.html');
const core = html.slice(s, e) + '\n*/';

const api = new Function(core +
  '\nreturn {compute, planCourseIndex, normName, normCode, parseScoreRows,' +
  ' PLAN: BUILTIN_PLAN, SAMPLE_RECORDS};')();

const { compute, planCourseIndex, parseScoreRows, PLAN, SAMPLE_RECORDS } = api;

/* ---------- 合成方案：只用来测引擎，数字都是编的 ---------- */
const TEST_PLAN = {
  id: 'test-plan',
  meta: {
    school: '测试大学', major: '测试专业', year: 2024, enrolledYear: 2024,
    totalTerms: 8, totalRequire: 16, notes: ['合成测试方案，与任何真实培养方案无关']
  },
  modules: [
    {
      id: 'm-req', name: '必修模块', require: 10, courses: [
        { code: 'T001', name: '高等数学A', credit: 4, terms: [1] },
        { code: 'T002', name: '大学英语I', credit: 3, terms: [1] },
        { code: 'T003', name: '体育I', credit: 3, terms: [1] }
      ]
    },
    {
      id: 'm-opt', name: '选修模块', require: 6, courses: [
        { code: 'T101', name: '选修甲', credit: 2, terms: [2] },
        { code: 'T102', name: '选修乙', credit: 2, terms: [2] },
        { code: 'T103', name: '选修丙', credit: 2, terms: [3] },
        { code: 'T104', name: '选修丁', credit: 2, terms: [3] }
      ]
    }
  ]
};

const hasPlan = !!(PLAN && PLAN.modules && PLAN.modules.length);
const P = hasPlan ? PLAN : TEST_PLAN;
const testCourses = TEST_PLAN.modules.reduce((a, m) => a.concat(m.courses), []);

let pass = 0, fail = 0, skip = 0;
function ok(cond, msg) {
  if (cond) pass++;
  else { fail++; console.log('FAIL: ' + msg); }
}
function near(a, b) { return Math.abs(a - b) < 0.011; }
function mod(r, id) { return r.modules.filter(m => m.id === id)[0]; }
function onlyIfPlan(fn) { if (hasPlan) fn(); else skip++; }

/* ================= 引擎：空状态 ================= */
let r0 = compute(TEST_PLAN, []);
ok(near(r0.totalPassed, 0), '空记录已修 0');
ok(r0.missingAll.length === testCourses.length, '空记录把所有课都算缺，实际 ' + r0.missingAll.length);
ok(r0.allClear === false, '空记录未完成');
ok(near(mod(r0, 'm-req').require, 10), '模块要求读得到');
ok(near(mod(r0, 'm-req').got, 0), '空记录模块已修 0');

/* ================= 引擎：匹配 ================= */
let r1 = compute(TEST_PLAN, [{ code: 'T001', name: '随便写', credit: 4, status: 'passed' }]);
ok(r1.unmatched.length === 0, '只给课号也能匹配');
ok(near(r1.totalPassed, 4), '课号匹配带出学分');

let r2 = compute(TEST_PLAN, [{ name: '大学英语I', status: 'passed' }]);
ok(r2.unmatched.length === 0, '只给课名也能匹配');
ok(near(r2.records[0].credit, 3), '课名匹配自动补学分，实际 ' + r2.records[0].credit);

let r4 = compute(TEST_PLAN, [{ name: '不存在的课', credit: 2, status: 'passed' }]);
ok(r4.unmatched.length === 1, '不认识的行进 unmatched');
ok(near(r4.totalPassed, 2), '未归属也计入总已修');

/* ================= 引擎：状态 ================= */
let r5 = compute(TEST_PLAN, [{ code: 'T001', name: '高等数学A', credit: 4, status: 'learning' }]);
ok(near(r5.totalPassed, 0) && near(r5.totalWithLearning, 4), '在修只进 totalWithLearning');

let r6 = compute(TEST_PLAN, [
  { code: 'T001', name: '高等数学A', credit: 4, status: 'failed' },
  { code: 'T001', name: '高等数学A', credit: 4, status: 'passed' }
]);
ok(near(r6.totalPassed, 4), '同一门挂了又过，按通过算且不重复计');
ok(r6.failedAll.length === 0, '已通过后不再算挂科');

let r7 = compute(TEST_PLAN, [{ code: 'T001', name: '高等数学A', credit: 4, status: 'failed' }]);
ok(near(r7.totalPassed, 0), '挂科不计已修');
ok(r7.failedAll.length === 1, '挂科进 failedAll');

/* ================= 引擎：全部修完 ================= */
const allTest = testCourses.map(c => ({ code: c.code, name: c.name, credit: c.credit, status: 'passed' }));
let rAll = compute(TEST_PLAN, allTest);
ok(rAll.missingAll.length === 0, '全修完无缺课');
ok(rAll.modules.every(m => m.done), '全修完每个模块都达成');
ok(near(rAll.totalPassed, 18), '全修完学分合计 18，实际 ' + rAll.totalPassed);
ok(rAll.allClear === true, '全修完 allClear');

/* ================= 引擎：成绩页整页解析 ================= */
const table = [
  '课程名称\t学分\t成绩',
  '旅游学概论\t3\t88',
  '高等数学III(A)\t4\t58',
  '旅游市场营销学\t3\t在修',
  '军事理论\t2\t优秀',
  '合计\t12\t'
].join('\n');
let p1 = parseScoreRows(table);
ok(p1.length === 4, '表头解析出 4 门，实际 ' + p1.length);
ok(p1[0].name === '旅游学概论' && near(p1[0].credit, 3), '第一行课程名/学分');
ok(p1[0].status === 'passed', '88 分算通过');
ok(p1[1].status === 'failed', '58 分算挂科');
ok(p1[2].status === 'learning', '「在修」算在修');
ok(p1[3].status === 'passed', '「优秀」算通过');

const tableNoScore = '课程号\t课程名称\t学分\n200310001\t旅游学概论\t3';
let p2 = parseScoreRows(tableNoScore);
ok(p2.length === 1 && p2[0].code === '200310001', '有课程号列时取到课号');
ok(p2[0].status === 'passed', '没有成绩列默认已通过');

let p3 = parseScoreRows('高等数学A(上) 5 通过\n操作系统 4 在修\nM101 数据结构 4');
ok(p3.length === 3, '无表头：一行一门解析出 3 门，实际 ' + p3.length);
ok(p3[0].name === '高等数学A(上)' && near(p3[0].credit, 5), '无表头：课名带括号');
ok(p3[1].status === 'learning', '无表头：在修');
ok(p3[2].code === 'M101' && near(p3[2].credit, 4), '无表头：课号 + 学分');

ok(parseScoreRows('').length === 0, '空文本返回空数组');
ok(parseScoreRows('随便一行没有学分的东西').length === 0, '认不出的行被丢掉');

/* ================= 引擎：教务系统 [课程号] 格式（真实粘贴） ================= */
const realPaste = [
  '1 [101110002]心理健康教育 2.0 32 通识教育课程/必修课 初修 考查 初修取得 91.0',
  '2 [101110003]军事理论 2.0 36 通识教育课程/必修课 初修 考查 初修取得 94.0',
  '7 [2003110011]形势与政策1（本科） 0.25 8 通识教育课程/必修课 初修 考试 初修取得 98.0',
  '13 [201021228]管理学 3.0 48 专业教育课程/必修课 初修 考试 初修取得 87.0 14 [201110008]大学体育A 1.0 32 通识教育课程/必修课 初修 考试 初修取得',
  '8 [200520005]高等数学IIIA 4.5 72 专业教育课程/必修课 初修 考试 初修取得 80.0'
].join('\n');
let p4 = parseScoreRows(realPaste);
ok(p4.length === 6, '5 行里挤了 6 门课，实际 ' + p4.length);
ok(p4[0].code === '101110002' && p4[0].name === '心理健康教育', '课号和课名都干净');
ok(near(p4[0].credit, 2), '学分取 2.0 而不是成绩 91，实际 ' + p4[0].credit);
ok(near(p4[2].credit, 0.25), '0.25 学分能识别');
ok(p4[3].code === '201021228' && p4[3].name === '管理学', '一行里两门课能拆开');
ok(p4[4].code === '201110008', '挤在同一行的第二门课排在后面');
ok(p4[4].status === 'learning', '没出成绩的课算在修，实际 ' + p4[4].status);

let p5 = parseScoreRows('操作系统 4 91');
ok(p5.length === 1 && near(p5[0].credit, 4), '一行里有学分也有成绩时取学分，实际 '
  + (p5[0] && p5[0].credit));

/* ================= 选修分组：只给课名也能认 ================= */
{
  const gPlan = {
    id: 'g-plan',
    meta: { school: '测试', major: '测试', totalRequire: 2 },
    modules: [{
      id: 'g1', name: '通识选修', require: 2,
      groups: [{ name: '四史（选 1 门）', require: 1, names: ['党史', '新中国史'] }],
      courses: [
        { code: 'A1', name: '党史', credit: 2, required: false, terms: [1] },
        { code: 'A2', name: '美术鉴赏', credit: 1, required: false, terms: [1] }
      ]
    }]
  };
  const rg = compute(gPlan, [{ name: '党史', status: 'passed' }]);
  ok(rg.modules[0].groups.length === 1, 'groups 读得到');
  ok(rg.modules[0].groupsOk === true, '分组只给 names 也能判定达标');
  ok(rg.modules[0].groups[0].got === 2, '分组已修学分，实际 ' + rg.modules[0].groups[0].got);
  const rg2 = compute(gPlan, [{ name: '美术鉴赏', status: 'passed' }]);
  ok(rg2.modules[0].groupsOk === false, '没修组里的课 → 分组不达标');
}

/* ================= 方案测试：只在带着真方案时跑 ================= */
if (hasPlan) {
  const allCourses = P.modules.reduce((a, m) => a.concat(m.courses || []), []);
  ok(allCourses.length > 100, '方案课程数 ' + allCourses.length);
  ok(near(P.meta.totalRequire, 160), '总要求 160');
  const codeSet = {};
  allCourses.forEach(c => { codeSet[c.code] = (codeSet[c.code] || 0) + 1; });
  ok(Object.keys(codeSet).every(k => codeSet[k] === 1), '课程号唯一');
  const sumModule = P.modules.reduce((a, m) => a + m.require, 0);
  ok(near(sumModule, 160), '模块要求之和 = 160，实际 ' + sumModule);
  const noGroup = P.modules.filter(m => !m.choiceGroups && !m.groups);
  ok(noGroup.every(m => near(m.courses.reduce((a, c) => a + c.credit, 0), m.require)),
    '没有选修分组的模块：课程学分之和 = 模块要求');
  ok(P.modules.length === 6, '六个模块');

  const all = allCourses.map(c => ({ code: c.code, name: c.name, credit: c.credit, status: 'passed' }));
  const rAllReal = compute(P, all);
  ok(rAllReal.totalPassed >= 160, '全修完 ≥160 学分，实际 ' + rAllReal.totalPassed);
  ok(rAllReal.missingAll.length === 0, '全修完无缺课');
  ok(rAllReal.modules.every(m => m.done), '全修完每个模块都达成');

  const rCode = compute(P, [{ code: '200520005', name: '高等数学IIIA', credit: 4.5, status: 'passed' }]);
  ok(rCode.unmatched.length === 0, '真方案里只给课号也能匹配');

  const rName = compute(P, [{ name: '旅游学概论', status: 'passed' }]);
  ok(rName.unmatched.length === 0, '真方案里只给课名也能匹配');
  ok(near(rName.records[0].credit, 2), '课名匹配自动补学分，实际 ' + rName.records[0].credit);

  const rFull = compute(P, [{ name: '旅游业概论(双语)', status: 'passed' }]);
  ok(rFull.unmatched.length === 0, '全角括号归一后能匹配');

  ok(near(mod(compute(P, []), 'gen-req').require, 44), '通识必修 44');
  ok(near(mod(compute(P, []), 'elective').require, 34), '专业选修 34');

  const rReal = compute(P, p4);
  ok(rReal.totalPassed < 20, '已修学分不该是几百，实际 ' + rReal.totalPassed);
  ok(rReal.unmatched.length === 0, '这 5 门都能对上方案，未匹配 ' + rReal.unmatched.length);

  const rS = compute(P, SAMPLE_RECORDS);
  ok(rS.unmatched.length === 0, '示例数据全部能匹配，未匹配 ' + rS.unmatched.length);
  ok(rS.totalPassed > 0 && rS.totalPassed < 160, '示例数据是"读了一半"的状态');
  ok(planCourseIndex && typeof planCourseIndex(P) === 'object', 'planCourseIndex 能建索引');
} else {
  skip += 20;
}

/* ---------- 汇总 ---------- */
console.log('\n' + (fail === 0 ? 'ALL PASS' : 'FAILED') +
  '  pass=' + pass + ' fail=' + fail + (skip ? ' skip=' + skip + '（方案已抽出，跳过方案校验）' : ''));
process.exit(fail ? 1 : 0);
