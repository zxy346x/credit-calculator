#!/usr/bin/env node
/* 方案自检：node tools/check-plan.js data/plans/xxx.json
   把培养方案抄成 JSON 时最容易踩的坑，这里都会报出来。 */
const fs = require('fs');
const path = require('path');

const target = process.argv[2];
if (!target) {
  console.log('用法: node tools/check-plan.js data/plans/xxx.json');
  process.exit(2);
}

const abs = path.resolve(process.cwd(), target);
const root = path.resolve(__dirname, '..');
let errors = 0, warns = 0;
const err = m => { errors++; console.log('  ✗ ' + m); };
const warn = m => { warns++; console.log('  ! ' + m); };

console.log('\n检查 ' + path.relative(root, abs));

let plan;
try {
  plan = JSON.parse(fs.readFileSync(abs, 'utf8'));
} catch (e) {
  console.log('  ✗ JSON 解析失败: ' + e.message);
  process.exit(1);
}

/* ---------- 基本字段 ---------- */
if (!plan.id) err('缺少 id');
if (!plan.meta) { err('缺少 meta'); process.exit(1); }

const m = plan.meta;
['school', 'major', 'year', 'enrolledYear', 'totalTerms', 'totalRequire'].forEach(k => {
  if (m[k] === undefined || m[k] === '') err('meta.' + k + ' 没填');
});
const totalTerms = Number(m.totalTerms) || 0;
const totalRequire = Number(m.totalRequire) || 0;
// 模板文件（id 以 school- 开头）只检查格式，不查学分对不对
const isTemplate = /^school-/.test(String(plan.id || ''));
if (totalTerms < 1 || totalTerms > 16) err('meta.totalTerms 看着不对: ' + m.totalTerms);
if (totalRequire <= 0) err('meta.totalRequire 必须大于 0');
if (m.enrolledYear && m.year && m.enrolledYear !== m.year) {
  warn('enrolledYear(' + m.enrolledYear + ') 和 year(' + m.year + ') 不一致，确认一下是"入学年"还是"方案年"');
}

/* ---------- 模块 ---------- */
if (!Array.isArray(plan.modules) || !plan.modules.length) {
  err('modules 是空的');
  process.exit(1);
}

const modIds = {};
plan.modules.forEach((mod, i) => {
  const tag = '模块#' + (i + 1) + ' ' + (mod.name || '(没名字)');
  if (!mod.id) err(tag + ' 缺少 id');
  else if (modIds[mod.id]) err(tag + ' id 重复: ' + mod.id);
  else modIds[mod.id] = 1;
  if (!mod.name) err(tag + ' 缺少 name');
  if (!(Number(mod.require) >= 0)) err(tag + ' require 不是数字');
  if (!Array.isArray(mod.courses) || !mod.courses.length) {
    err(tag + ' courses 是空的');
    return;
  }

  let sum = 0, requiredSum = 0;
  mod.courses.forEach((c, j) => {
    const ct = tag + ' 课程#' + (j + 1) + ' ' + (c.name || '(没名字)');
    if (!c.name) err(ct + ' 缺少 name');
    if (!(Number(c.credit) >= 0) || isNaN(Number(c.credit))) err(ct + ' credit 不是数字');
    if (c.required !== false && Number(c.credit) > 0) requiredSum += Number(c.credit);
    if (Number(c.credit) > 0) sum += Number(c.credit);
    if (c.terms) {
      if (!Array.isArray(c.terms)) err(ct + ' terms 应该是数组，如 [1] 或 [3,4]');
      else c.terms.forEach(t => {
        if (!(t >= 1) || t > totalTerms) err(ct + ' terms 里的 ' + t + ' 超出 1..' + totalTerms);
      });
    }
  });

  const hasGroup = (mod.groups && mod.groups.length) || (mod.choiceGroups && mod.choiceGroups.length);
  const req = Number(mod.require) || 0;
  if (!hasGroup && !isTemplate) {
    if (Math.abs(sum - req) > 0.01) {
      err(tag + ' 课程学分之和 ' + round(sum) + ' ≠ require ' + req
        + '（差 ' + round(sum - req) + '，这是最常见的抄错）');
    }
  } else if (hasGroup) {
    // 有分组：必修部分不能超过 require，分组覆盖的课程要存在
    const codeSet = {};
    mod.courses.forEach(c => { if (c.code) codeSet[String(c.code).trim()] = 1; });
    (mod.groups || []).concat(mod.choiceGroups || []).forEach(g => {
      if (!g.name) err(tag + ' 有分组没写 name');
      if (!(Number(g.require) >= 0)) err(tag + ' 分组「' + (g.name || '?') + '」require 不是数字');
      (g.codes || []).forEach(code => {
        if (!codeSet[String(code).trim()]) {
          err(tag + ' 分组「' + (g.name || '?') + '」里的课程号 ' + code + ' 不在 courses 里');
        }
      });
    });
    if (numOf(mod.groups) > req + 0.01) warn(tag + ' groups 要求之和大于 require，确认是否写错');
  }
});

/* ---------- 全方案 ---------- */
const sumRequire = plan.modules.reduce((a, x) => a + (Number(x.require) || 0), 0);
if (!isTemplate && Math.abs(sumRequire - totalRequire) > 0.01) {
  err('模块 require 之和 ' + round(sumRequire) + ' ≠ meta.totalRequire ' + totalRequire
    + '（差 ' + round(sumRequire - totalRequire) + '）');
}

const codeMap = {};
plan.modules.forEach(mod => (mod.courses || []).forEach(c => {
  if (!c.code) return;
  const k = String(c.code).trim();
  codeMap[k] = (codeMap[k] || 0) + 1;
}));
const dup = Object.keys(codeMap).filter(k => codeMap[k] > 1);
if (dup.length) err('课程号重复: ' + dup.slice(0, 8).join(', ') + (dup.length > 8 ? ' …' : ''));
const noCode = plan.modules.reduce((a, mod) =>
  a + (mod.courses || []).filter(c => !c.code).length, 0);
if (noCode) warn(noCode + ' 门课没写课程号，只能靠课名匹配（容易撞名）');

/* ---------- 和 index.json 对不对得上 ---------- */
const indexPath = path.join(root, 'data', 'index.json');
if (!isTemplate && fs.existsSync(indexPath)) {
  let index = [];
  try { index = JSON.parse(fs.readFileSync(indexPath, 'utf8')); } catch (e) { warn('data/index.json 读不了'); }
  const hit = index.filter(x => x.id === plan.id)[0];
  if (!hit) {
    err('data/index.json 里没有 id=' + plan.id + ' 这一条，网页下拉框里不会出现');
  } else {
    const rel = path.relative(path.join(root, 'data'), abs).replace(/\\/g, '/');
    if (hit.file !== rel) err('index.json 里 file 写的是 "' + hit.file + '"，实际路径是 "' + rel + '"');
    if (Number(hit.totalRequire) !== totalRequire) {
      warn('index.json 的 totalRequire(' + hit.totalRequire + ') 和方案里的(' + totalRequire + ') 不一致');
    }
  }
}

/* ---------- 汇总 ---------- */
const courseCount = plan.modules.reduce((a, mod) => a + (mod.courses || []).length, 0);
console.log('  模块 ' + plan.modules.length + ' 个 / 课程 ' + courseCount + ' 门 / 要求 ' + totalRequire + ' 学分');
if (isTemplate) console.log('  （这是模板文件，只检查了格式，不检查学分是否凑够）');
console.log(errors === 0
  ? (warns === 0 ? '  ✓ 通过' : '  ✓ 通过（' + warns + ' 条提醒）')
  : '  ✗ ' + errors + ' 个错误' + (warns ? '，' + warns + ' 条提醒' : ''));
process.exit(errors ? 1 : 0);

function round(n) { return Math.round(n * 10) / 10; }
function numOf(groups) {
  return (groups || []).reduce((a, g) => a + (Number(g.require) || 0), 0);
}
