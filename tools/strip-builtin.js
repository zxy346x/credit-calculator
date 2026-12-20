#!/usr/bin/env node
/* 上传前处理工具：把 index.html 里内置的培养方案抽成空壳，并检查仓库里有没有夹带个人信息。

   用法（在仓库根目录跑）：
     node tools/strip-builtin.js check              只检查，不改任何文件
     node tools/strip-builtin.js strip              抽掉内置方案（自动备份到 .strip-backup/）
     node tools/strip-builtin.js strip --purge      抽掉内置方案，同时清空 data/plans 与 data/index.json
     node tools/strip-builtin.js restore            从 .strip-backup 还原 index.html 和 data/

   抽掉之后：
     - 双击 index.html 仍然能打开，只是没有方案可算，会提示「导入方案文件」
     - node core.test.js 只跑引擎测试，方案测试自动跳过（会打印 skip=N）
     - 想再放回来：restore，或者直接改 data/index.json 让页面加载 data/plans 里的方案

   退出码：check 发现问题返回 1，全部通过返回 0。
*/
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BACKUP = path.join(ROOT, '.strip-backup');
const HTML = path.join(ROOT, 'index.html');
const DATA_PLANS = path.join(ROOT, 'data', 'plans');
const DATA_INDEX = path.join(ROOT, 'data', 'index.json');

const SKIP_DIRS = new Set(['.git', 'node_modules', '.strip-backup']);
const TEXT_EXT = new Set(['.html', '.js', '.json', '.md', '.txt', '.yml', '.yaml', '.css', '.jsonc']);

const BLANK_SHELL = [
  "  var BUILTIN_PLAN = {",
  "    id: 'blank',",
  "    meta: {",
  "      school: '', major: '（还没有方案）', year: 0, enrolledYear: 0,",
  "      totalTerms: 8, totalRequire: 0,",
  "      notes: [",
  "        '这个网站没有内置任何学校的培养方案 —— 方案要靠大家各自上传。',",
  "        '最快的办法：点上方「导入方案文件」，选一份你手上的方案 JSON（同学给你的、或自己按模板填的）。',",
  "        '想让自己学校出现在下拉框里、让全站都能选：照《上传方案指南.md》把它提交到 data/plans/ 并登记到 data/index.json。'",
  "      ]",
  "    },",
  "    modules: []",
  "  };"
].join('\n');

/* ---------------- 小工具 ---------------- */
const c = {
  red: s => '\x1b[31m' + s + '\x1b[0m',
  green: s => '\x1b[32m' + s + '\x1b[0m',
  yellow: s => '\x1b[33m' + s + '\x1b[0m',
  dim: s => '\x1b[90m' + s + '\x1b[0m',
  bold: s => '\x1b[1m' + s + '\x1b[0m'
};

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function rel(p) { return path.relative(ROOT, p).split(path.sep).join('/'); }

// 从 'var BUILTIN_PLAN' 后面那个 '{' 开始做括号配对，返回对象结束的 '}' 下标
function findObjectEnd(src, openIdx) {
  let depth = 0, q = null, esc = false;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (q) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { q = ch; continue; }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      if (nl < 0) return -1;
      i = nl;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const endc = src.indexOf('*/', i + 2);
      if (endc < 0) return -1;
      i = endc + 1;
      continue;
    }
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function locateBuiltin(html) {
  const decl = html.indexOf('var BUILTIN_PLAN');
  if (decl < 0) return null;
  const open = html.indexOf('{', decl);
  if (open < 0) return null;
  const end = findObjectEnd(html, open);
  if (end < 0) return null;
  return { decl, open, end };
}

function countCourses(html) {
  const s = html.indexOf('var STATUS_LABEL');
  const e = html.indexOf('CORE END');
  if (s < 0 || e < 0 || !locateBuiltin(html)) return 0;
  try {
    const plan = new Function(html.slice(s, e) + '\n*/\nreturn BUILTIN_PLAN;')();
    return (plan.modules || []).reduce((n, m) => n + (m.courses || []).length, 0);
  } catch (err) {
    return 0;   // 语法坏了就当没有，别在检查阶段崩掉
  }
}

function ensureGitignore() {
  const p = path.join(ROOT, '.gitignore');
  const need = ['.strip-backup/'];
  let txt = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  const missing = need.filter(n => txt.split(/\r?\n/).indexOf(n) < 0);
  if (!missing.length) return null;
  txt = (txt ? txt.replace(/\s*$/, '\n') : '') + missing.join('\n') + '\n';
  fs.writeFileSync(p, txt, 'utf8');
  return missing;
}

/* ---------------- check ---------------- */
function check() {
  const files = walk(ROOT);
  const problems = [];
  const warns = [];
  const notes = [];

  // 1) 有没有把「导出备份」出来的成绩文件放进仓库
  for (const f of files) {
    const ext = path.extname(f).toLowerCase();
    if (ext !== '.json') continue;
    let obj = null;
    try { obj = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { continue; }
    const hasRecords = obj && Array.isArray(obj.records);
    const looksBackup = /备份|backup|成绩/i.test(path.basename(f));
    if (hasRecords && obj.records.length) {
      problems.push(rel(f) + '：里面有 records 数组（' + obj.records.length +
        ' 条），像是「导出备份」的成绩文件。成绩只能留在自己浏览器里，别提交。');
    } else if (looksBackup && !hasRecords) {
      warns.push(rel(f) + '：文件名像成绩备份，确认一下不是个人数据。');
    }
    if (obj && obj.schools && Object.keys(obj.schools).length) {
      problems.push(rel(f) + '：里面有 schools 字段（' + Object.keys(obj.schools).length +
        ' 个校名），这是你在页面里填的校名，不该提交。');
    }
  }

  // 2) 敏感词 / 学号 / 身份证 / 手机号
  const IDCARD = /(^|[^\d])([1-9]\d{5}(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dXx])([^\d]|$)/;
  const PHONE = /(^|[^\d])(1[3-9]\d{9})([^\d]|$)/;
  const SENSITIVE = ['学号', '身份证', '准考证', '家庭住址', '监护人'];
  for (const f of files) {
    if (!TEXT_EXT.has(path.extname(f).toLowerCase())) continue;
    if (rel(f) === 'tools/strip-builtin.js') continue;   // 本文件自己带这些词
    const txt = fs.readFileSync(f, 'utf8');
    for (const w of SENSITIVE) {
      const lines = txt.split(/\r?\n/).filter(l => l.indexOf(w) >= 0);
      // 「不要填学号」「没有把身份证提交进来」这类是在提醒别人，不算个人信息
      const RULE = /(❌|不要|别|禁止|勿|切勿|不得|避免|不能|不可|没有|不含|不带|不放|只放|仅放|隐私|个人信息)/;
      const real = lines.filter(l => !RULE.test(l));
      if (real.length) warns.push(rel(f) + '：出现「' + w + '」字样，确认一下是不是个人信息。');
    }
    const idm = txt.match(IDCARD);
    if (idm) problems.push(rel(f) + '：出现疑似身份证号 ' + idm[2].slice(0, 6) + '********' + idm[2].slice(-4));
    const phm = txt.match(PHONE);
    if (phm) warns.push(rel(f) + '：出现疑似手机号 ' + phm[2].slice(0, 3) + '****' + phm[2].slice(-4));
  }

  // 3) 方案情况
  const html = fs.readFileSync(HTML, 'utf8');
  const builtinCourses = countCourses(html);
  if (builtinCourses > 0) {
    warns.push('index.html 内置了 ' + builtinCourses + ' 门课的培养方案 —— 上传后任何人打开网页源码都能读到。' +
      '要抽掉：node tools/strip-builtin.js strip');
  }
  let idx = [];
  try { idx = JSON.parse(fs.readFileSync(DATA_INDEX, 'utf8')); } catch (e) { warns.push('data/index.json 读不了或不是合法 JSON'); }
  if (Array.isArray(idx) && idx.length) {
    const filled = idx.filter(b => b.school && !/待补|待填/.test(b.school)).map(b => b.school);
    notes.push('data/index.json 登记了 ' + idx.length + ' 份方案：' + idx.map(b => b.id).join('、'));
    if (filled.length) notes.push('其中 school 已填的：' + filled.join('、') + '（会显示在所有访客的页面上，但那是学校名不是个人信息）');
  } else {
    notes.push('data/index.json 是空的，页面会把内置方案当默认');
  }
  let planFiles = [];
  try { planFiles = fs.readdirSync(DATA_PLANS).filter(n => n.endsWith('.json')); } catch (e) { /* 没有目录 */ }
  if (planFiles.length) notes.push('data/plans 里有 ' + planFiles.length + ' 个文件：' + planFiles.join('、'));

  // 4) 页面会不会往外发数据
  const urls = [...new Set(html.match(/https?:\/\/[^\s'"<>)]+/g) || [])].filter(u => !/www\.w3\.org/.test(u));
  const fetches = html.match(/fetch\([^)]{0,60}/g) || [];
  if (urls.length) warns.push('index.html 里有 ' + urls.length + ' 个外部 URL，检查是不是上报/统计：' + urls.slice(0, 3).join(' '));
  else notes.push('index.html 没有外部 URL（没有统计脚本、没有 CDN）');
  const external = fetches.filter(f => !/DATA_ROOT/.test(f));
  if (external.length) problems.push('有 fetch 没走 DATA_ROOT：' + external.join(' '));
  else notes.push('fetch 全部指向本地 data/（' + fetches.length + ' 处）');

  /* ---------------- 输出 ---------------- */
  console.log(c.bold('\n上传前自检') + c.dim('  ' + rel(ROOT)));
  console.log(c.dim('─'.repeat(64)));
  notes.forEach(n => console.log('  ' + c.dim('·') + ' ' + n));
  if (warns.length) {
    console.log('\n' + c.yellow('要注意 ' + warns.length + ' 条：'));
    warns.forEach(w => console.log('  ' + c.yellow('!') + ' ' + w));
  }
  if (problems.length) {
    console.log('\n' + c.red('有问题 ' + problems.length + ' 条（别就这样上传）：'));
    problems.forEach(p => console.log('  ' + c.red('×') + ' ' + p));
  }
  if (!warns.length && !problems.length) {
    console.log('\n' + c.green('✔ 没发现个人信息，也没发现外部上报，可以传。'));
  } else if (!problems.length) {
    console.log('\n' + c.green('✔ 没有硬性问题。') + c.yellow('上面 ' + warns.length + ' 条确认过是正常的就行。'));
  }
  console.log('');
  return problems.length ? 1 : 0;
}

/* ---------------- strip ---------------- */
function strip(purge) {
  const html = fs.readFileSync(HTML, 'utf8');
  const loc = locateBuiltin(html);
  if (!loc) {
    console.log(c.red('× 没找到 var BUILTIN_PLAN，可能已经抽过了。'));
    return 1;
  }
  const courses = countCourses(html);
  if (courses === 0) {
    console.log(c.yellow('· 内置方案已经是空的，跳过 index.html。'));
  } else {
    fs.mkdirSync(BACKUP, { recursive: true });
    fs.copyFileSync(HTML, path.join(BACKUP, 'index.html'));
    const next = html.slice(0, loc.decl) + BLANK_SHELL + html.slice(loc.end + 1);

    // 先验证语法：把 CORE 段切出来 new Function 一次，坏了就不写盘
    const s = next.indexOf('var STATUS_LABEL');
    const e = next.indexOf('CORE END');
    if (s < 0 || e < 0) { console.log(c.red('× CORE 标记没找到，放弃修改')); return 1; }
    try {
      new Function(next.slice(s, e) + '\n*/');
    } catch (err) {
      console.log(c.red('× 替换后语法不通过，已放弃修改：' + err.message));
      return 1;
    }
    fs.writeFileSync(HTML, next, 'utf8');
    console.log(c.green('✔ index.html 里的 ' + courses + ' 门课已抽掉（原文件备份在 .strip-backup/index.html）'));
  }

  if (purge) {
    let moved = 0;
    if (fs.existsSync(DATA_PLANS)) {
      const bd = path.join(BACKUP, 'data-plans');
      fs.mkdirSync(bd, { recursive: true });
      for (const n of fs.readdirSync(DATA_PLANS)) {
        if (!n.endsWith('.json') || n.startsWith('_')) continue;  // _template.json 留着当模板
        fs.renameSync(path.join(DATA_PLANS, n), path.join(bd, n));
        moved++;
      }
    }
    if (fs.existsSync(DATA_INDEX)) {
      fs.mkdirSync(BACKUP, { recursive: true });
      fs.copyFileSync(DATA_INDEX, path.join(BACKUP, 'index.json'));
      fs.writeFileSync(DATA_INDEX, '[]\n', 'utf8');
    }
    console.log(c.green('✔ data/plans 里 ' + moved + ' 份方案挪到 .strip-backup/data-plans/，data/index.json 已清空'));
  }

  const gi = ensureGitignore();
  if (gi) console.log(c.dim('  .gitignore 里补了：' + gi.join(' ')));

  console.log('\n下一步：');
  console.log('  node core.test.js                   ' + c.dim('引擎测试应该全过，方案测试会自动跳过'));
  console.log('  打开 index.html 看一眼             ' + c.dim('应该显示「还没有方案」，点「导入方案文件」能选方案'));
  console.log('  然后按 README 第三节传到 GitHub Pages');
  console.log(c.dim('  反悔就 node tools/strip-builtin.js restore'));
  console.log('');
  return 0;
}

/* ---------------- restore ---------------- */
function restore() {
  let n = 0;
  const bi = path.join(BACKUP, 'index.html');
  if (fs.existsSync(bi)) { fs.copyFileSync(bi, HTML); n++; console.log(c.green('✔ index.html 已还原')); }
  const bd = path.join(BACKUP, 'data-plans');
  if (fs.existsSync(bd)) {
    fs.mkdirSync(DATA_PLANS, { recursive: true });
    for (const f of fs.readdirSync(bd)) { fs.copyFileSync(path.join(bd, f), path.join(DATA_PLANS, f)); n++; }
    console.log(c.green('✔ data/plans 还原了 ' + fs.readdirSync(bd).length + ' 份方案'));
  }
  const bj = path.join(BACKUP, 'index.json');
  if (fs.existsSync(bj)) { fs.copyFileSync(bj, DATA_INDEX); console.log(c.green('✔ data/index.json 已还原')); }
  if (!n) { console.log(c.yellow('· .strip-backup 里没有可还原的东西')); return 1; }
  console.log(c.dim('\n  node core.test.js 应该又是满血状态（没有 skip）'));
  return 0;
}

/* ---------------- 入口 ---------------- */
const cmd = (process.argv[2] || 'check').toLowerCase();
const flags = process.argv.slice(3);
if (cmd === 'check') process.exit(check());
else if (cmd === 'strip') process.exit(strip(flags.includes('--purge')));
else if (cmd === 'restore') process.exit(restore());
else {
  console.log('用法：node tools/strip-builtin.js check|strip [--purge]|restore');
  process.exit(1);
}
