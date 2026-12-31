#!/usr/bin/env node
// ae.mjs — agent-experience 确定性步骤 CLI（plan agent-skills-opt todo 6）
// 零第三方依赖：仅 node:{fs,crypto,path,os,child_process}。store 一律只读；validate/score/verify-anchors 目标只读。
// 机器检查面分工：lint.sh 保留跨文件/git 类检查（§9/§12），格式类检查归 validate；lint.sh 转 deprecated，文件保留供人工过渡。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// store 解析链：--store 旗标（main 内解析，最高优先） > AE_EXP_STORE env >
// ~/.config/silicon-memory/config 的 SM_EXP_STORE > legacy ~/.dotfiles 路径（本机/评测 fakehome 兼容） > ~/.agent-experiences
function resolveDefaultStore() {
  if (process.env.AE_EXP_STORE) return process.env.AE_EXP_STORE;
  try {
    const cfg = fs.readFileSync(path.join(os.homedir(), '.config', 'silicon-memory', 'config'), 'utf8');
    const m = cfg.split('\n').find((l) => /^\s*SM_EXP_STORE=/.test(l));
    if (m) return m.replace(/^\s*SM_EXP_STORE=/, '').trim();
  } catch {} // config 缺席属常态，顺链而下
  const legacy = path.join(os.homedir(), '.dotfiles', '.agent-experiences');
  if (fs.existsSync(legacy)) return legacy;
  return path.join(os.homedir(), '.agent-experiences');
}
const REQUIRED_KEYS = ['id', 'created_at', 'type', 'project', 'summary', 'tags', 'status', 'schema_version'];
const TYPE_ENUM = ['debug', 'architecture', 'integration', 'tool', 'decision', 'other'];
const EPISTEMIC_ENUM = ['observational', 'interpretive', 'belief']; // 可选键 epistemic 的枚举（belief=结构化信念，holds/falsifies 必填；缺省=未分型）
const ID_RE = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/;
const KEY_LINE_RE = /^([A-Za-z][A-Za-z0-9_-]*): ?(.*)$/;
// 与盘上 INDEX.md 头注逐字节一致（legacy 规则：无 summary 的记录第 5 列回填 title）
const INDEX_HEADER = [
  '# Experience Index',
  '',
  '> Derived cache. Regenerable from the experience files. Do not hand-edit beyond appending rows. Column 5 is summary (title for legacy rows).',
  '> Rebuild: `grep -h "^id:" experiences/*.md 2>/dev/null | sort`',
  '',
  'id | date | type | project | summary | tags',
  '---|------|------|---------|-------|------',
];

// ---- 解析：flat frontmatter（无嵌套/多行值；键列 0 起）+ 正文首个 H1 作 title ----
function parseFile(text) {
  const lines = text.split('\n');
  const fm = new Map();
  const fmLines = [];
  let bodyStart = lines.length;
  let fmClosed = false;
  if (lines[0] === '---') {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i] === '---') { bodyStart = i + 1; fmClosed = true; break; }
      fmLines.push(lines[i]);
      const m = KEY_LINE_RE.exec(lines[i]);
      if (m) fm.set(m[1], m[2]);
    }
  }
  const h1 = lines.slice(bodyStart).find((l) => /^# .+/.test(l));
  // hasFm＝闭合围栏存在（正文可空）——EOF 恰在闭合 --- 的文件不再误报 NO_FRONTMATTER，与 index 消费口径一致
  return { fm, fmLines, hasFm: fmClosed, title: h1 ? h1.slice(2) : null };
}

const readOk = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };

const listExperiences = (store) => {
  const dir = path.join(store, 'experiences');
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort(); } catch {}
  return names.map((f) => path.join(dir, f));
};

// ---- id：YYYYMMDD-HHMMSS-<4hex>（crypto.randomBytes，同 live Step 2 语义） ----
function mintId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${ts}-${crypto.randomBytes(2).toString('hex')}`;
}

function cmdId() {
  return { rc: 0, out: `${mintId()}\n` };
}

// ---- INDEX 追加一行：排序位插入（保 index --check 恒绿）；无数据行（缺文件/0 字节/仅头）按 fresh 整写 header+行，与 regenerateIndex 逐字节一致 ----
function appendIndexRow(store, row) {
  const idx = path.join(store, 'INDEX.md');
  let data = [];
  let lines = [];
  if (fs.existsSync(idx)) {
    lines = fs.readFileSync(idx, 'utf8').split('\n');
    data = lines.map((l, k) => (/^20/.test(l) ? k : -1)).filter((k) => k >= 0); // 数据行＝id 起始
  }
  if (!data.length) { // 0 字节文件 split 出 ['']，不得产出无头 INDEX
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(idx, [...INDEX_HEADER, row].join('\n') + '\n');
    return;
  }
  let at = data[data.length - 1] + 1;
  for (const k of data) if (lines[k] > row) { at = k; break; }
  lines.splice(at, 0, row);
  const text = lines.join('\n');
  fs.writeFileSync(idx, text.endsWith('\n') ? text : `${text}\n`);
}

// ---- capture 后库提交（不 push）：store 常脏会拦主仓检出上的交付闸（agora advance_local_target
//      local_target_dirty 终局失败）——capture 即收编同会话手写脏面（skill-uses/reuses/reviews）。
//      非 git 库 store＝静默跳过；.capture.lock 锁内在场，exclude pathspec 防其入库；
//      index.lock 竞争重试两次（agentctl practice_git_commit 同款）；提交失败仅告警不回滚
//      （记录已落盘且重试安全，残余脏面由后续 capture/groom 收编）。----
function gitCommitStore(store, id) {
  let realStore = store;
  try { realStore = fs.realpathSync(store); } catch {} // 软链 store 归一——git pathspec 视 symlink 绝对路径为 outside repository（Git 2.43 实证）
  let root = '';
  try {
    const r = spawnSync('git', ['-C', realStore, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
    if (r.status !== 0) return;
    root = r.stdout.trim();
  } catch { return; }
  const user = os.userInfo().username;
  let failStage = '', failRc = 0, failErr = '';
  const note = (stage, r) => { failStage = stage; failRc = r.status; failErr = `${r.stderr || ''}${r.stdout || ''}`.trim(); };
  for (let attempt = 0; ; attempt++) {
    let add = spawnSync('git', ['-C', root, 'add', '--', realStore, ':(exclude,glob)**/.capture.lock'], { encoding: 'utf8' });
    if (add.status !== 0) // store 命中机器本地排除（.git/info/exclude）时整路径拒止——退 -u 只收 tracked 改动，新文件按排除面搁浅
      add = spawnSync('git', ['-C', root, 'add', '-u', '--', realStore], { encoding: 'utf8' });
    if (add.status === 0) {
      const staged = spawnSync('git', ['-C', root, 'diff', '--cached', '--quiet', '--', realStore], { encoding: 'utf8' });
      if (staged.status === 0) return; // 无新脏面（幂等重放）
      if (staged.status === 1) {
        // U1 判例（2026-12-23 dotfiles a36de42d）：message 只写 id，夹带面（同仓其他 capture/
        // retire 标记）审计落空——枚举 staged 面（store 相对路径＋A/M/D/R 状态），subject 帽 200
        const st = spawnSync('git', ['-C', root, 'diff', '--cached', '--name-status', '--', realStore], { encoding: 'utf8' });
        const storeRel = path.relative(root, realStore);
        const scope = (st.stdout || '').split('\n').map(s => s.trim()).filter(Boolean)
          .map(l => l.split('\t').map(p => p.startsWith(storeRel + '/') ? p.slice(storeRel.length + 1) : p).join(' '))
          .join(', ');
        let msg = `memory(capture): ${id}` + (scope ? ` — ${scope}` : '');
        if (msg.length > 200) msg = msg.slice(0, 197) + '…';
        const cm = spawnSync('git', ['-C', root, '-c', `user.name=${user}`, '-c', `user.email=${user}@localhost`,
          'commit', '-m', msg, '--', realStore], { encoding: 'utf8' });
        if (cm.status === 0) return;
        note('commit', cm);
      } else note('diff', staged);
    } else note('add', add);
    if (attempt >= 2) {
      const one = failErr.replace(/\s+/g, ' ').slice(0, 200); // 单行截断防爆炸
      process.stderr.write(`capture-commit-failed id=${id} stage=${failStage} rc=${failRc} error=${one}\n`);
      return;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  }
}

// ---- capture 预检闸（dream ag-4b1d5d）：写盘前同 project+type 候选经收窄谓词
//      （tags 交集≥1 或 summary/根因关键词重叠：≥2 个不同过滤后键）命中、且未在草稿 related:/supersedes:/conflicts-with:
//      链申报、未 --force-new → stderr 列候选＋处置提示，rc2，store 零接触 ----
// 停用词表（评审 I-1）：无停用词面时任意两段自然语言 summary 近乎必撞，闸自我失效——固定 20 词，勿增删
const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'this', 'that', 'when', 'then', 'into', 'over', 'also', 'been', 'was', 'are', 'not', 'but', 'you', 'has', 'had']);
function gateKeywords(s) {
  // ASCII 实义词（≥3 字符、非纯数字、非停用词）＋含 CJK 字符的二元组（近似词；纯 ASCII 二元组如 v2 不发射）
  const out = new Set();
  for (const w of String(s ?? '').toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/)) {
    if (!w) continue;
    if (/^[a-z0-9]+$/.test(w)) {
      if (w.length >= 3 && !/^\d+$/.test(w) && !STOP.has(w)) out.add(w);
      continue;
    }
    for (let i = 0; i + 2 <= w.length; i++) {
      const bg = w.slice(i, i + 2);
      if (/[\u4e00-\u9fff]/.test(bg)) out.add(bg);
    }
  }
  return out;
}

// 根因行：body 的 ## Root Cause／## 根因 段内容（至下一 ## 标题；无段 → 空）
function rootCauseOf(text) {
  const lines = text.split('\n');
  const open = lines.indexOf('---');
  const close = lines.indexOf('---', open + 1);
  const body = lines.slice(close + 1);
  const start = body.findIndex((l) => /^##\s*(root cause|根因)\s*$/i.test(l));
  if (start === -1) return '';
  const seg = [];
  for (const l of body.slice(start + 1)) {
    if (/^##\s/.test(l)) break;
    seg.push(l);
  }
  return seg.join('\n');
}

const fmIdList = (v) => String(v ?? '').split(/[,;\s]+/).filter(Boolean);
const fmTagSet = (v) => new Set(String(v ?? '').split(/[,;\s]+/).filter(Boolean));

function captureGate(store, fm, text, title) {
  const project = fm.get('project') ?? '';
  const type = fm.get('type') ?? '';
  const draftTags = fmTagSet(fm.get('tags'));
  const draftKeys = gateKeywords(`${fm.get('summary') ?? title ?? ''}\n${rootCauseOf(text)}`);
  // 已处置豁免：草稿 related:/supersedes:/conflicts-with: 链申报过的命中 id → 放行
  const declared = new Set([...fmIdList(fm.get('related')), ...fmIdList(fm.get('supersedes')), ...fmIdList(fm.get('conflicts-with'))]);
  const hits = [];
  for (const file of listExperiences(store)) {
    const t = readOk(file);
    if (t === null) continue;
    const { fm: cfm, title: ctitle } = parseFile(t);
    if ((cfm.get('project') ?? '') !== project || (cfm.get('type') ?? '') !== type) continue;
    const id = cfm.get('id') ?? path.basename(file, '.md');
    if (declared.has(id)) continue;
    const cTags = fmTagSet(cfm.get('tags'));
    let narrowed = false;
    for (const tg of draftTags) if (cTags.has(tg)) { narrowed = true; break; }
    if (!narrowed) {
      const cKeys = gateKeywords(`${cfm.get('summary') ?? ctitle ?? ''}\n${rootCauseOf(t)}`);
      let shared = 0; // 关键词路径阈值：≥2 个不同键（评审 I-1；tags 路径仍 ≥1）
      for (const k of draftKeys) if (cKeys.has(k)) shared++;
      if (shared >= 2) narrowed = true;
    }
    if (narrowed) hits.push({ id, summary: cfm.get('summary') ?? ctitle ?? '' });
  }
  if (!hits.length) return null;
  return [
    `capture: 预检闸命中 ${hits.length} 条同 project+type 近重候选（收窄谓词：tags 交集或 summary/根因关键词重叠≥2；store 零接触）：`,
    ...hits.map((h) => `  - ${h.id}  ${h.summary}`),
    '处置：同事件→更新旧记录勿新建；有增量→草稿 frontmatter related: 链接命中 id；确认独立→加 --force-new。',
    `结论对立（同前提反建议）→ 草稿 frontmatter conflicts-with: ${hits[0].id} 链接对立条目，并在汇报中显式说明对立，勿静默入库。`,
  ].join('\n') + '\n';
}

// ---- capture --from：草稿落盘（gt-24a8）。id 缺省铸+回填（扫描止于闭合围栏）；ID_RE 前置校验防路径逃逸；
//      重复 id／空 related（lint §5 实例 20261022-162609-0544）／INDEX 列破坏值（created_at・回填 title 含 |）／控制字节拒绝；
//      validate 经临时目录 <id>.md 跑以满足 id=stem 契约，失败清临时、store 零接触；
//      store 写阶段锁文件串行化（并发 capture 防 INDEX 读-改-写丢行，陈旧锁 10s 抢占），任一步失败回滚记录文件——重试安全 ----
//      预检闸（dream ag-4b1d5d）：同 project+type 近重候选收窄命中且未申报 → rc2 零接触（先于 id 铸造） ----
function cmdCapture(store, draftPath, forceNew = false) {
  const text = readOk(draftPath);
  if (text === null) return { rc: 2, out: `capture: 草稿不可读: ${draftPath}\n` + usage() };
  const { fm, hasFm, title } = parseFile(text);
  if (!hasFm) return { rc: 1, out: 'capture: 草稿缺 frontmatter（--- 围栏），拒绝\n' };
  // 预检闸先于 id 铸造/INDEX/落盘（store 零接触；--force-new 显式越过）
  if (!forceNew) {
    const gate = captureGate(store, fm, text, title);
    if (gate) return { rc: 2, out: '', err: gate };
  }
  let id = fm.get('id');
  const minted = id === undefined || id.trim() === '';
  if (minted) id = mintId();
  else if (!ID_RE.test(id)) return { rc: 1, out: `capture: id 格式非法: ${id}\n` };
  const related = fm.get('related');
  if (related !== undefined && related.trim() === '') return { rc: 1, out: 'capture: 空 related 行拒绝（lint §5，实例 20261022-162609-0544）\n' };
  const createdAt = fm.get('created_at') ?? '';
  if (createdAt.includes('|')) return { rc: 1, out: 'capture: created_at 含 | 拒绝（INDEX 列完整性）\n' };
  if (!fm.has('summary') && (title ?? '').includes('|')) return { rc: 1, out: 'capture: 无 summary 时回填 title 含 | 拒绝（INDEX 列完整性）\n' };
  let out = text;
  if (minted) {
    const lines = text.split('\n');
    const open = lines.indexOf('---');
    const close = lines.indexOf('---', open + 1);
    const at = lines.findIndex((l, k) => k > open && k < close && /^id:/.test(l));
    if (at !== -1) lines[at] = `id: ${id}`;
    else lines.splice(open + 1, 0, `id: ${id}`);
    out = lines.join('\n');
  }
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(out)) return { rc: 1, out: 'capture: 含控制字节拒绝（lint §5 同源）\n' };
  let tmp;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-capture-'));
  } catch (e) {
    return { rc: 2, out: `capture: 临时目录不可用: ${e.message}\n` };
  }
  try {
    fs.writeFileSync(path.join(tmp, `${id}.md`), out);
    const v = cmdValidate(path.join(tmp, `${id}.md`));
    if (v.rc !== 0) return { rc: 1, out: `capture: validate 未过，store 零接触\n${v.out}` };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  try {
    fs.mkdirSync(store, { recursive: true }); // fresh store 也要能落锁文件（R2-M2：--store 指向普通文件等环境错误干净 rc2）
  } catch (e) {
    return { rc: 2, out: `capture: store 不可用: ${e.message}\n` };
  }
  const lockPath = path.join(store, '.capture.lock');
  const lockToken = crypto.randomBytes(8).toString('hex');
  const deadline = Date.now() + 10_000;
  let lockFd = -1;
  for (;;) {
    try { lockFd = fs.openSync(lockPath, 'wx'); fs.writeFileSync(lockFd, lockToken); break; }
    catch (e) {
      if (e.code !== 'EEXIST') return { rc: 2, out: `capture: 锁不可用: ${e.message}\n` };
      let stale = true;
      try { stale = Date.now() - fs.statSync(lockPath).mtimeMs > 10_000; } catch {} // 锁已消失→重试即得
      if (stale) { try { fs.unlinkSync(lockPath); } catch {} } // 抢占陈旧锁；失败也过下界＋sleep（R2-M1 热旋修复）
      if (Date.now() > deadline) return { rc: 1, out: 'capture: store 锁等待超时，稍后重试\n' };
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    if (fs.existsSync(path.join(store, 'experiences', `${id}.md`))) return { rc: 1, out: `capture: 重复 id 拒绝: ${id}\n` };
    const target = path.join(store, 'experiences', `${id}.md`);
    const row = [id, createdAt, fm.get('type') ?? '', fm.get('project') ?? '', fm.has('summary') ? fm.get('summary') : (title ?? ''), fm.get('tags') ?? ''].join(' | ');
    const idxPath = path.join(store, 'INDEX.md');
    let idxBackup = null;
    try {
      fs.mkdirSync(path.join(store, 'experiences'), { recursive: true }); // R2-M3：入内层 try，环境错误走干净 rc1
      idxBackup = readOk(idxPath);
      fs.writeFileSync(target, out);
      appendIndexRow(store, row);
    } catch (e) {
      try { fs.unlinkSync(target); } catch {} // 回滚半完成态——重试安全
      if (idxBackup !== null) { try { fs.writeFileSync(idxPath, idxBackup); } catch {} } // INDEX 半写还原（R2-L5）
      return { rc: 1, out: `capture: store 写入失败已回滚: ${e.message}\n` };
    }
    gitCommitStore(store, id); // 锁内提交：脏面即落即净（随后的锁内 auto-sync 接管收敛）
    let syncErr = '';
    try {
      const sv = holdLockAlive(lockPath, () => syncStore(store, { deadline: Date.now() + 30000 }));
      if (sv.mode !== 'skipped') syncErr = `sync: ${sv.mode}${sv.reason ? ' ' + sv.reason : ''}\n`; // skipped（no-git/无 upstream/off/detached）静默
    } catch { syncErr = 'sync: local-only error\n'; } // 解耦铁律：sync 任何异常不改 capture exit code
    return { rc: 0, out: `${id}\n${target}\n`, ...(syncErr ? { err: syncErr } : {}) };
  } finally {
    try {
      let mine = false;
      try { mine = fs.readFileSync(lockPath, 'utf8') === lockToken; } catch {} // 所有权校验：被抢占后不得误删后继锁（R2-M4）
      if (mine) fs.unlinkSync(lockPath);
    } catch {}
    try { fs.closeSync(lockFd); } catch {}
  }
}

// ---- dedup：全文大小写不敏感匹配（保守超集——live Step 1 为大小写敏感 grep -l，取超集方向免漏报）；
//      只报命中不裁决，三分支判断留给 agent。命中底座 storeMdHits＝扫面＋前缀过滤（verifier 允许表）＋匹配＋统一 hit 形状，
//      experienceHits/verifierHits 共用（F2 [3][4] 去重）；排序策略由调用点传入（有意不同：
//      experience=文件名序（listExperiences 已序），verifier=全路径码元序——此处只执行不裁决） ----
function storeMdHits(store, needle, { allTree = false, allowPrefixes = [], sort = (l) => l, skip = null } = {}) {
  const files = [];
  if (allTree) {
    const walk = (dir) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.md')) files.push(p);
      }
    };
    walk(store);
  } else {
    files.push(...listExperiences(store));
  }
  const hits = [];
  for (const file of sort(files)) {
    const rel = path.relative(store, file);   // 每文件算一次（前缀过滤共用）
    if (allowPrefixes.length && !allowPrefixes.some((pre) => rel.startsWith(pre))) continue;
    const text = readOk(file);
    if (text === null || !text.toLowerCase().includes(needle)) continue;
    const { fm, title } = parseFile(text);
    if (skip && skip(fm)) continue;
    hits.push({
      file,
      title,
      type: fm.get('type') ?? null,
      tags: (fm.get('tags') ?? '').split(',').map((t) => t.trim()).filter(Boolean),
    });
  }
  return hits;
}

function experienceHits(store, needle) {
  // 温层退役滤除（warm-supersede-marking 教条）：带 superseded_by/promoted_to 标记的条目不再作为现行指导命中
  return storeMdHits(store, needle, { skip: (fm) => fm.has('superseded_by') || fm.has('promoted_to') });
}

function cmdDedup(store, word, scope) {
  if (scope === 'verifier') return { rc: 0, out: JSON.stringify({ hits: verifierHits(store, word.toLowerCase()) }) + '\n' };
  return { rc: 0, out: JSON.stringify({ hits: experienceHits(store, word.toLowerCase()) }) + '\n' };
}

// ---- supersede/promote：温层退役标记（warm-supersede-marking 教条：零物理删除，生命周期由 frontmatter 可选键合成）----
// supersede <id> --by <新经验id> → superseded_by（被推翻）；promote <id> --to <语义页引用> → promoted_to（已升华）。
// 标记后 experiences/ 作用域查询默认滤除；INDEX.md 仍全量列示（库存面与查询面分离）。重复标记＝幂等改写指针。
function updateFmMark(file, key, value) {
  const lines = (readOk(file) ?? '').split('\n');
  if (lines[0] !== '---') return { rc: 1, out: `${path.basename(file)}: 无 frontmatter\n` };
  let done = false;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') { lines.splice(i, 0, `${key}: ${value}`); done = true; break; }
    if (lines[i].startsWith(`${key}: `)) { lines[i] = `${key}: ${value}`; done = true; break; }
  }
  if (!done) return { rc: 1, out: `${path.basename(file)}: frontmatter 未闭合\n` };
  fs.writeFileSync(file, lines.join('\n'));
  return { rc: 0, out: `${path.basename(file, '.md')}: ${key}=${value}\n` };
}

function cmdMark(store, id, key, value) {
  const file = path.join(store, 'experiences', `${id}.md`);
  if (!readOk(file)) return { rc: 2, out: `${key}: 经验不存在: ${id}\n` + usage() };
  return updateFmMark(file, key, value);
}

// ---- dedup --scope=verifier：盲视作用域——verifier 角色不得经查重复读到经验正文、知识层与经验派生聚合。
//      允许表（allowlist 反转，唯一前缀，相对 store 根）：practice/＝practice 子系统自有轮次台账/记录/scratch，
//      即契约「仅任务规约/执行证据/协议路径可命中」——INDEX.md/reuses.md/skill-uses.md 等经验派生聚合天然不可见
//      （黑名单枚举会随派生文件增长漏排成 Existence Oracle，allowlist 堵死）。无 flag 路径逐字节不变（仍只扫 <store>/experiences/）。
const VERIFIER_ALLOW_PREFIXES = ['practice/'];   // 段边界：尾随 / 防匹配兄弟目录（practice2/ 等）

function verifierHits(store, needle) {
  return storeMdHits(store, needle, { allTree: true, allowPrefixes: VERIFIER_ALLOW_PREFIXES, sort: (l) => l.sort() }); // 全树过允许表，全路径码元序
}
// ---- validate：frontmatter 契约（references/operations.md Step 3 清单 + templates.md Schema）----   // [ocr-10] 段横幅还原（此前插入吞噬）
// 必填键齐全（archived 豁免 summary）/ 单行平面值 / summary 禁 | 与 ASCII ": "（全角 ： OK）/ tags 与 project 禁 | / type 枚举 / id 格式=文件名 stem
function cmdValidate(file) {
  const findings = [];
  const push = (code, subject, evidence, supportedFixes) => findings.push({ code, subject, evidence, supportedFixes });
  const text = readOk(file);
  if (text === null) {
    push('UNREADABLE_FILE', 'file', file, ['检查路径是否正确']);
  } else {
    const { fm, fmLines, hasFm } = parseFile(text);
    if (!hasFm) push('NO_FRONTMATTER', 'frontmatter', '文件未以 --- 开头并关闭', ['用 --- 包裹平面 key: value 块（每行一键，列 0 起）']);
    for (const l of fmLines) {
      if (l.trim() !== '' && !KEY_LINE_RE.test(l)) {
        push('MULTILINE_VALUE', 'frontmatter', l.trim(), ['frontmatter 须平面单行——每行一个 key: value，嵌套/续行内容移入 body']);
      }
    }
    const archived = fm.get('status') === 'archived'; // archived 豁免 summary（lint.sh §2 语义，存量 archived 记录无 summary）
    for (const k of REQUIRED_KEYS) {
      if (archived && k === 'summary') continue;
      if (!fm.has(k)) push('MISSING_KEY', k, 'frontmatter 无该键', [`在 frontmatter 补一行 \`${k}: <value>\`（flat 单行）`]);
    }
    const id = fm.get('id');
    if (id !== undefined) {
      if (!ID_RE.test(id)) push('ID_FORMAT', 'id', id, ['格式须为 YYYYMMDD-HHMMSS-<4hex>（hex 恰 4 位），重新生成：node bin/ae.mjs id']);
      const stem = path.basename(file).replace(/\.md$/, '');
      if (id !== stem) push('ID_STEM_MISMATCH', 'id', `id=${id} vs 文件名 stem=${stem}`, ['id 必须等于文件名 stem；以 id 重命名文件或修正 id']);
    }
    const summary = fm.get('summary');
    if (summary !== undefined) {
      if (summary.includes('|')) push('SUMMARY_PIPE', 'summary', summary, ['ASCII | 是 INDEX 列分隔符——改写为文字或全角 ｜，或移入 body']);
      if (summary.includes(': ')) push('SUMMARY_ASCII_COLON', 'summary', summary, ['ASCII 冒号+空格破坏 cut 解析——改用全角 ：或去掉冒号后空格']);
    }
    for (const k of ['tags', 'project']) {
      const v = fm.get(k);
      if (v !== undefined && v.includes('|')) push('PIPE_IN_FIELD', k, v, ['ASCII | 是 INDEX 列分隔符——改写为文字或全角 ｜']);
    }
    const type = fm.get('type');
    if (type !== undefined && !TYPE_ENUM.includes(type)) {
      push('TYPE_ENUM', 'type', type, [`type 只能是 ${TYPE_ENUM.join(' | ')} 之一`]);
    }
    const epistemic = fm.get('epistemic');
    if (epistemic !== undefined && !EPISTEMIC_ENUM.includes(epistemic)) {
      push('EPISTEMIC_ENUM', 'epistemic', epistemic, [`epistemic 只能是 ${EPISTEMIC_ENUM.join(' | ')} 之一（可选键，缺省=未分型）`]);
    }
    if (epistemic === 'belief') { // #0025：belief 记录必带 holds/falsifies（非空单行）
      for (const k of ['holds', 'falsifies']) {
        const v = fm.get(k);
        if (v === undefined || v.trim() === '') {
          push('BELIEF_MISSING_FIELD', k, `epistemic: belief 要求 ${k}: 非空单行`, [`在 frontmatter 补一行 \`${k}: <条件>\`（flat 单行）`]);
        }
      }
    }
  }
  const out = findings.length ? findings.map((f) => JSON.stringify(f)).join('\n') + '\n' : '';
  return { rc: findings.length ? 1 : 0, out };
}

// ---- index --check：由 frontmatter 重生成 INDEX.md 与盘上 diff（一致 rc0／漂移 rc1 并打印漂移行）----
function regenerateIndex(store) {
  const rows = [];
  for (const file of listExperiences(store)) {
    const { fm, title } = parseFile(readOk(file));
    const id = fm.get('id');
    if (id === undefined) continue;
    const summary = fm.has('summary') ? fm.get('summary') : (title ?? '');
    rows.push([id, fm.get('created_at') ?? '', fm.get('type') ?? '', fm.get('project') ?? '', summary, fm.get('tags') ?? ''].join(' | '));
  }
  rows.sort();
  return [...INDEX_HEADER, ...rows].join('\n') + '\n';
}

function cmdIndexCheck(store) {
  const regen = regenerateIndex(store);
  const diskRaw = readOk(path.join(store, 'INDEX.md'));
  if (diskRaw === null) return { rc: 1, out: 'INDEX.md not found under store\n' };
  // 行尾空白与文件尾空行视为装饰性差异不判漂移；行序（sorted）漂移仍算
  const canon = (s) => s.split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').replace(/\s+$/, '');
  const diskLines = canon(diskRaw).split('\n');
  const regenLines = canon(regen).split('\n');
  if (diskLines.join('\n') === regenLines.join('\n')) return { rc: 0, out: 'INDEX.md in sync\n' };
  const counts = (arr) => { const m = new Map(); for (const l of arr) m.set(l, (m.get(l) ?? 0) + 1); return m; };
  const diskCounts = counts(diskLines), regenCounts = counts(regenLines);
  const drift = [];
  for (const [l, n] of diskCounts) if ((regenCounts.get(l) ?? 0) < n) drift.push(`- ${l}`);
  for (const [l, n] of regenCounts) if ((diskCounts.get(l) ?? 0) < n) drift.push(`+ ${l}`);
  if (drift.length === 0) { // 集合相同=纯行序漂移，报告首个错位点
    const i = diskLines.findIndex((l, idx) => l !== regenLines[idx]);
    drift.push(`- ${diskLines[i]}`, `+ ${regenLines[i]}`);
  }
  return { rc: 1, out: drift.join('\n') + '\n' };
}

// ---- syncStore：store 与远端机械收敛（pull --rebase --autostash → push；capture 落盘 commit 后自动调用，
//      `sync` 子命令显式调用同一逻辑）。守卫链不满足 → skipped（store 零接触）；任何失败降级 local-only
//      纯本地——永不抛出、永不阻塞 capture（调用方 try/catch 双保险）。冲突机械策略见 resolveSyncConflict。
//      deadline 只在 rebase 发起前/push 前检查——rebase 一旦开始必须走完（完成或 abort），不留半截。----
// verdict: {mode:'synced'|'local-only'|'skipped', reason?, pushed:boolean}
//   synced＝pull+push 均成；skipped＝守卫链（no-git/sm-sync-off/no-upstream/detached）；local-only＝尝试过但降级
function syncStore(store, opts = {}) {
  const verdict = (mode, reason, pushed = false) => ({ mode, ...(reason ? { reason } : {}), pushed });
  try {
    let real = store;
    try { real = fs.realpathSync(store); } catch {} // 软链 store 归一（gitCommitStore 同款，symlink 绝对路径 git 视为仓外）
    if (!fs.existsSync(path.join(real, '.git'))) return verdict('skipped', 'no-git');
    if (process.env.SM_SYNC === 'off') return verdict('skipped', 'sm-sync-off');
    const git = (args, extra = {}) => {
      const { env, ...rest } = extra;
      return spawnSync('git', ['-C', real, ...args], {
        encoding: 'utf8',
        timeout: 30000, // 单调用硬帽——deadline 只查调用间隙，凭据提示/网络悬挂不得拖垮 capture（沿仓内 spawnSync git timeout 范式）
        ...rest,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(env ?? {}) }, // 凭据提示直接开 /dev/tty 绕过管道，须显式关死
      });
    };
    if ((git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout || '').trim() === 'HEAD') return verdict('skipped', 'detached'); // 先于 upstream——detached 态 @{u} 解析必失败，后置则此守卫不可达
    if (git(['rev-parse', '--abbrev-ref', '@{u}']).status !== 0) return verdict('skipped', 'no-upstream');
    const expired = () => opts.deadline !== undefined && Date.now() > opts.deadline;
    const user = os.userInfo().username;
    const ident = ['-c', `user.name=${user}`, '-c', `user.email=${user}@localhost`]; // rebase/autostash 落提交需 identity（gitCommitStore 同款）
    for (let attempt = 0; ; attempt++) {
      if (expired()) return verdict('local-only', 'deadline');
      const pr = git([...ident, 'pull', '--rebase', '--autostash']);
      if (pr.status !== 0) {
        if (attempt >= 1) return verdict('local-only', 'conflict'); // 重试轮再撞 → 放弃（预算与 push 竞态同源）
        const c = resolveSyncConflict(real, git, ident); // rebase 已开始：必须走完（完成或 abort），deadline 不在此打断
        if (c !== 'resolved') return verdict('local-only', c === 'aborted' ? 'conflict' : 'pull-failed');
      }
      if (expired()) return verdict('local-only', 'deadline');
      if (git(['push', '--quiet']).status === 0) return verdict('synced', null, true);
      if (attempt >= 1) return verdict('local-only', 'push-race'); // 恰重试一轮（pull --rebase → push），再败放弃
    }
  } catch {
    return verdict('local-only', 'error');
  }
}

// ---- 机械冲突策略：pull --rebase 冲突按 porcelain 未合并集合分流——仅 INDEX.md→regenerateIndex 重写；
//      仅 reuses.md→剥标记 union（行首日期字段稳定排序去重，两侧行零丢失）；含 experiences/ 或混合→abort
//      （保守：条目正文冲突留给人工裁决）。返回 'resolved'|'aborted'|'none'（none＝非冲突态失败，如网络）；
//      add/continue 半途失败即 abort 还原，不留半截。----
function resolveSyncConflict(real, git, ident) {
  const unmerged = (git(['status', '--porcelain']).stdout || '')
    .split('\n').filter((l) => /^(UU|AA|DD|AU|UA|DU|UD)/.test(l)).map((l) => l.slice(3).trim());
  if (!unmerged.length) return 'none';
  const only = (p) => unmerged.length === 1 && unmerged[0] === p;
  if (!only('INDEX.md') && !only('reuses.md')) { git(['rebase', '--abort']); return 'aborted'; }
  const file = only('INDEX.md') ? 'INDEX.md' : 'reuses.md';
  try {
    if (file === 'INDEX.md') {
      fs.writeFileSync(path.join(real, 'INDEX.md'), regenerateIndex(real)); // 双方 experiences 文件已进工作树，重建即并集
    } else {
      const keep = (readOk(path.join(real, 'reuses.md')) ?? '').split('\n')
        .filter((l) => l && !/^(<{7}|={7}|>{7})/.test(l));
      fs.writeFileSync(path.join(real, 'reuses.md'), [...new Set(keep)].sort().join('\n') + '\n'); // '#' 头注恒先于日期行
    }
  } catch { git(['rebase', '--abort']); return 'aborted'; } // 写入段失败（EACCES/ENOSPC/regen 遇畸形条目）也须 abort 还原——rebase 半截残留会让后续 sync 被 detached 守卫永久静默跳过
  const cont = () => git([...ident, 'rebase', '--continue'], { env: { GIT_EDITOR: 'true' } });
  if (git(['add', file]).status !== 0 || cont().status !== 0) { git(['rebase', '--abort']); return 'aborted'; }
  return 'resolved';
}

// ---- .capture.lock 同款惯例（wx 抢锁＋陈旧抢占＋10s 等待）：显式 sync 持锁与并发 capture 互斥；
//      capture 自动同步在 cmdCapture 锁内运行故不重复持锁。返回 null＝锁不可用/等待超时 ----
function acquireSyncLock(store) {
  const lockPath = path.join(store, '.capture.lock');
  const token = crypto.randomBytes(8).toString('hex');
  const deadline = Date.now() + 10_000;
  for (;;) {
    let fd;
    try { fd = fs.openSync(lockPath, 'wx'); } catch (e) {
      if (e.code !== 'EEXIST') return null;
      let stale = true;
      try { stale = Date.now() - fs.statSync(lockPath).mtimeMs > 10_000; } catch {}
      if (stale) { try { fs.unlinkSync(lockPath); } catch {} }
      if (Date.now() > deadline) return null;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      continue;
    }
    try { fs.writeFileSync(fd, token); } catch { try { fs.closeSync(fd); } catch {} return null; }
    return { lockPath, token, fd };
  }
}

function releaseSyncLock(l) {
  try {
    let mine = false;
    try { mine = fs.readFileSync(l.lockPath, 'utf8') === l.token; } catch {} // 所有权校验（R2-M4 同源）
    if (mine) fs.unlinkSync(l.lockPath);
  } catch {}
  try { fs.closeSync(l.fd); } catch {}
}

// ---- 锁心跳：持锁面（30s sync 预算）超过等待方 10s 陈旧抢占阈值，须持续续 mtime 防活锁被抢占（互斥铁律）。
//      心跳走 detached 子进程——setInterval 在主线程会被 spawnSync 整体阻塞（12s push 期间零触发，实测），
//      只有独立进程能跨过同步 git 调用续锁。子进程 /proc 探活父进程（SIGKILL/OOM 杀持有者后 finally 不跑，
//      心跳必须随父亡，否则锁永鲜活、陈旧抢占自愈被净回归——C 册实证）＋300s 寿命硬帽兜底 zombie 父。
//      '--' 分隔防 - 开头 store 路径被 node 当 CLI option 解析（spawn 静默失败→互斥静默失效）。----
const LOCK_HEARTBEAT_SRC = `const fs=require('node:fs');
const pp='/proc/'+process.argv[2];
const t=setInterval(()=>{ let alive=true; try{fs.statSync(pp)}catch{alive=false}
  if(!alive)process.exit();
  try{const d=new Date();fs.utimesSync(process.argv[1],d,d)}catch{}},5000);
setTimeout(()=>process.exit(),300000);`;

function holdLockAlive(lockPath, fn) {
  const hb = spawn(process.execPath, ['-e', LOCK_HEARTBEAT_SRC, '--', lockPath, String(process.pid)], { detached: true, stdio: 'ignore' });
  hb.on('error', () => {}); // 心跳失能降级为裸持锁（与改动前等价），不传染主流程
  hb.unref();
  try { return fn(); } finally { hb.kill(); }
}

// ---- 显式 sync 子命令：与并发 capture 同 .capture.lock 互斥；verdict 单行 JSON → stdout
//      （verify 管道 2>/dev/null | grep 消费 stdout，故 verdict 走 out 而非 err）；synced/skipped rc0、local-only rc1 ----
function cmdSync(store) {
  let lock = null;
  try { fs.mkdirSync(store, { recursive: true }); lock = acquireSyncLock(store); } catch {}
  if (!lock) return { rc: 1, out: `${JSON.stringify({ mode: 'local-only', reason: 'lock-busy', pushed: false })}\n` };
  try {
    const v = holdLockAlive(lock.lockPath, () => syncStore(store, { deadline: Date.now() + 30000 }));
    return { rc: v.mode === 'local-only' ? 1 : 0, out: `${JSON.stringify(v)}\n` };
  } finally { releaseSyncLock(lock); }
}

// ---- selfcheck：临时夹具 store 断言 validate/dedup/index 各 happy+failure 路径（含一条 legacy 无 summary 行）----
function cmdSelfcheck() {
  let pass = 0, fail = 0;
  const ok = (cond, name) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`); cond ? pass++ : fail++; };
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-selfcheck-'));
  try {
    const expDir = path.join(fixture, 'experiences');
    fs.mkdirSync(expDir);
    fs.writeFileSync(path.join(expDir, '20260101-090000-aaaa.md'), [
      '---', 'id: 20260101-090000-aaaa', 'created_at: 2026-01-01', 'type: debug', 'project: FixtureProj',
      'summary: DMA-BUF 黑屏根因——desktop-GL-via-EGL 呈现断裂（全角冒号测试：OK）',
      'tags: dmabuf,egl,test', 'status: draft', 'schema_version: 1', '---',
      '# DMA-BUF 呈现断裂修复', '', 'body', '',
    ].join('\n'));
    fs.writeFileSync(path.join(expDir, '20260101-090500-bbbb.md'), [ // legacy：无 summary 行
      '---', 'id: 20260101-090500-bbbb', 'created_at: 2026-01-01', 'type: integration', 'project: LegacyProj',
      'tags: legacy,no-summary', 'status: confirmed', 'schema_version: 1', '---',
      '# sherpa-onnx 符号版本混合对修复', '', 'body', '',
    ].join('\n'));

    // validate happy
    let r = cmdValidate(path.join(expDir, '20260101-090000-aaaa.md'));
    ok(r.rc === 0 && r.out === '', 'validate happy: 干净文件 rc0');

    // validate failure 路径逐个触发（stem 与 id 保持一致以隔离单一发现，除非断言对象本身是 stem）
    const bad = (stem, fields) => {
      const f = path.join(expDir, `${stem}.md`);
      fs.writeFileSync(f, ['---', `id: ${stem}`, 'created_at: 2026-01-02', 'type: debug', 'project: P', ...fields, 'status: draft', 'schema_version: 1', '---', '# T', ''].join('\n'));
      return cmdValidate(f);
    };
    const badNames = [];
    const expect = (stem, fields, code, name) => {
      badNames.push(`${stem}.md`);
      const res = bad(stem, fields);
      ok(res.rc === 1 && res.out.includes(code), `validate failure: ${name}`);
    };
    expect('20260101-100000-c001', [], 'MISSING_KEY', '缺 summary 键 → MISSING_KEY');
    expect('20260101-100001-c002', ['summary: a | b'], 'SUMMARY_PIPE', 'summary 含 | → SUMMARY_PIPE');
    expect('20260101-100002-c003', ['summary: ascii: colon'], 'SUMMARY_ASCII_COLON', 'summary 含 ASCII 冒号空格 → SUMMARY_ASCII_COLON');
    expect('20260101-100003-c004', ['summary: ok', 'type: blog'], 'TYPE_ENUM', 'type 越枚举 → TYPE_ENUM');
    expect('20260101-100004-c005', ['summary: ok', '  nested: continuation'], 'MULTILINE_VALUE', '缩进续行 → MULTILINE_VALUE');
    expect('20260101-100005-c00g', ['summary: ok'], 'ID_FORMAT', 'id 尾缀非 hex → ID_FORMAT');
    {
      const stem = '20260101-100006-c007';
      const f = path.join(expDir, `${stem}.md`);
      fs.writeFileSync(f, ['---', 'id: 20260101-100006-c00x', 'created_at: 2026-01-02', 'type: debug', 'project: P', 'summary: ok', 'status: draft', 'schema_version: 1', '---', '# T', ''].join('\n'));
      badNames.push(`${stem}.md`);
      const res = cmdValidate(f);
      ok(res.rc === 1 && res.out.includes('ID_STEM_MISMATCH'), 'validate failure: id ≠ 文件名 stem → ID_STEM_MISMATCH');
    }
    for (const n of badNames) fs.rmSync(path.join(expDir, n)); // 清坏样本，保留两条正样本

    // dedup happy（大小写不敏感：小写查询命中大写 frontmatter/H1）
    r = cmdDedup(fixture, 'dma-buf');
    const hits = JSON.parse(r.out).hits;
    ok(r.rc === 0 && hits.length === 1 && hits[0].file.endsWith('20260101-090000-aaaa.md')
      && hits[0].title === 'DMA-BUF 呈现断裂修复' && hits[0].type === 'debug' && hits[0].tags.includes('dmabuf'),
      'dedup happy: 小写词命中大写内容，title/type/tags 解析正确');
    // dedup failure
    r = cmdDedup(fixture, 'zzz-no-such-token');
    ok(r.rc === 0 && JSON.parse(r.out).hits.length === 0, 'dedup failure: 无命中 → hits 空数组 rc0');

    // verifier scope（allowlist 反转，ocr-2/4 自检）：派生聚合盲视＋practice/ 台账可命中＋兄弟前缀边界＋坏 scope rc2
    {
      fs.writeFileSync(path.join(fixture, 'INDEX.md'), 'id | date | type | project | summary | tags\n20260101-090000-aaaa | 2026-01-01 | debug | FixtureProj | aggwordonlyinindex | dmabuf\n');
      fs.writeFileSync(path.join(fixture, 'reuses.md'), '# date | id | project | harness | outcome | note\n2026-01-05 | 20260101-090000-aaaa | P | opencode | helped | aggwordonlyinreuses\n');
      fs.mkdirSync(path.join(fixture, 'practice', 'rounds'), { recursive: true });
      fs.writeFileSync(path.join(fixture, 'practice', 'rounds', '20260101-000000-c0ff.md'), 'round ledger: evidenceword\n');
      fs.mkdirSync(path.join(fixture, 'practice2'));
      fs.writeFileSync(path.join(fixture, 'practice2', 'sibling.md'), 'sibling: evidenceword\n');
      fs.mkdirSync(path.join(fixture, 'experiences2'));
      fs.writeFileSync(path.join(fixture, 'experiences2', 'sibling-exp.md'), 'sibling-exp: aggwordonlyinindex\n');
      r = cmdDedup(fixture, 'aggwordonlyinindex', 'verifier');
      ok(r.rc === 0 && JSON.parse(r.out).hits.length === 0, 'verifier scope: INDEX.md/reuses.md 派生聚合盲视 → 0 hits');
      r = cmdDedup(fixture, 'dma-buf', 'verifier');
      ok(JSON.parse(r.out).hits.length === 0, 'verifier scope: experiences/ 经验正文盲视 → 0 hits');
      r = cmdDedup(fixture, 'evidenceword', 'verifier');
      ok(r.rc === 0 && JSON.parse(r.out).hits.length === 1 && JSON.parse(r.out).hits[0].file.includes('/practice/rounds/'), 'verifier scope: practice/rounds 台账可命中');
      ok(!JSON.parse(r.out).hits.some((h) => h.file.includes('practice2') || h.file.includes('experiences2')), 'verifier scope: 兄弟目录 practice2/·experiences2/ 不因前缀混淆命中（段边界）');
      r = main(['--store', fixture, 'dedup', 'w', '--scope=badscope']);
      ok(r.rc === 2, 'verifier scope: 未知 --scope 值 → rc2');
      r = main(['--store', fixture, 'dedup', '--verbose']);
      ok(r.rc === 2, 'dedup: 未知 --flag 拒绝 rc2（不误作关键词，ocr-5）');
      fs.rmSync(path.join(fixture, 'experiences2'), { recursive: true });
      fs.rmSync(path.join(fixture, 'practice2'), { recursive: true });
      fs.rmSync(path.join(fixture, 'practice'), { recursive: true });
      fs.rmSync(path.join(fixture, 'INDEX.md'));
      fs.rmSync(path.join(fixture, 'reuses.md'));
    }
    // index happy（legacy 行第 5 列回填 title）
    const regen = regenerateIndex(fixture);
    fs.writeFileSync(path.join(fixture, 'INDEX.md'), regen);
    const legacyRow = regen.split('\n').find((l) => l.startsWith('20260101-090500-bbbb'));
    ok(legacyRow !== undefined && legacyRow.includes('sherpa-onnx 符号版本混合对修复'), 'index legacy: 无 summary 记录第 5 列回填 title');
    r = cmdIndexCheck(fixture);
    ok(r.rc === 0, 'index happy: 重生成 INDEX 与盘上一致 rc0');
    // index failure（篡改一行 → 漂移行打印）
    fs.writeFileSync(path.join(fixture, 'INDEX.md'), regen.replace('DMA-BUF 黑屏根因', 'TAMPERED'));
    r = cmdIndexCheck(fixture);
    ok(r.rc === 1 && r.out.includes('- ') && r.out.includes('+ ') && r.out.includes('DMA-BUF 黑屏根因'), 'index failure: 行漂移 → rc1 并打印 -/+ 漂移行');

    // validate archived（lint.sh §2 语义：status: archived 豁免 summary，其余键仍必填）
    {
      const stem = '20260101-110000-d001';
      const f = path.join(expDir, `${stem}.md`);
      fs.writeFileSync(f, ['---', `id: ${stem}`, 'created_at: 2026-01-03', 'type: debug', 'project: ArchProj',
        'tags: arch', 'status: archived', 'schema_version: 1', '---', '# Archived record', ''].join('\n'));
      ok(cmdValidate(f).rc === 0, 'validate archived: archived 无 summary → 豁免 rc0');
      fs.writeFileSync(f, ['---', `id: ${stem}`, 'created_at: 2026-01-03', 'type: debug', 'project: ArchProj',
        'status: archived', 'schema_version: 1', '---', '# Archived record', ''].join('\n')); // 再抽掉 tags
      const resArch = cmdValidate(f);
      ok(resArch.rc === 1 && resArch.out.includes('MISSING_KEY') && resArch.out.includes('"subject":"tags"')
        && !resArch.out.includes('"subject":"summary"'), 'validate archived failure: archived 缺 tags → 仍 MISSING_KEY（仅豁免 summary）');
      fs.rmSync(f);
    }
    // validate failure: tags/project 含 | → PIPE_IN_FIELD（INDEX 列分隔符防护，与 SUMMARY_PIPE 同因扩展）
    for (const [stem, fmLine, field] of [['20260101-110001-d002', 'tags: a|b', 'tags'], ['20260101-110002-d003', 'project: P|Q', 'project']]) {
      const f = path.join(expDir, `${stem}.md`);
      fs.writeFileSync(f, ['---', `id: ${stem}`, 'created_at: 2026-01-03', 'type: debug', 'project: P', 'summary: ok', fmLine, 'status: draft', 'schema_version: 1', '---', '# T', ''].join('\n'));
      const res = cmdValidate(f);
      ok(res.rc === 1 && res.out.includes('PIPE_IN_FIELD') && res.out.includes(`"subject":"${field}"`), `validate failure: ${field} 含 | → PIPE_IN_FIELD(${field})`);
      fs.rmSync(f);
    }
    // EOF-at-fence：frontmatter 恰在文件尾闭合（无尾随换行、无正文）——validate 与 index 口径一致
    {
      const stem = '20260101-110003-e00f';
      const f = path.join(expDir, `${stem}.md`);
      fs.writeFileSync(f, ['---', `id: ${stem}`, 'created_at: 2026-01-03', 'type: tool', 'project: EofProj',
        'summary: eof fence', 'tags: eof', 'status: draft', 'schema_version: 1', '---'].join('\n'));
      const res = cmdValidate(f);
      const row = regenerateIndex(fixture).split('\n').find((l) => l.startsWith(stem));
      ok(res.rc === 0 && row !== undefined && row.includes('EofProj'), 'EOF-at-fence: 无正文无尾随换行 → validate rc0 且 index 消费其键（口径一致）');
      fs.rmSync(f);
    }
    // epistemic 可选键：合法值通过、非法值报 EPISTEMIC_ENUM（报错格式仿 TYPE_ENUM）
    {
      const stem = '20260101-120000-f001';
      const f = path.join(expDir, `${stem}.md`);
      fs.writeFileSync(f, ['---', `id: ${stem}`, 'created_at: 2026-01-04', 'type: debug', 'project: P',
        'summary: ok', 'tags: epi', 'epistemic: observational', 'status: confirmed', 'schema_version: 1', '---', '# T', ''].join('\n'));
      ok(cmdValidate(f).rc === 0, 'epistemic happy: 合法值 observational → rc0');
      fs.writeFileSync(f, ['---', `id: ${stem}`, 'created_at: 2026-01-04', 'type: debug', 'project: P',
        'summary: ok', 'tags: epi', 'epistemic: vibes', 'status: draft', 'schema_version: 1', '---', '# T', ''].join('\n'));
      const resEpi = cmdValidate(f);
      ok(resEpi.rc === 1 && resEpi.out.includes('EPISTEMIC_ENUM'), 'epistemic failure: 非法值 → EPISTEMIC_ENUM');
      // #0025：belief 合法值——holds/falsifies 齐 → rc0；缺则 BELIEF_MISSING_FIELD
      fs.writeFileSync(f, ['---', `id: ${stem}`, 'created_at: 2026-01-04', 'type: other', 'project: P',
        'summary: ok', 'tags: epi', 'epistemic: belief', 'status: draft', 'schema_version: 1',
        'holds: 上下文 A 内成立', 'falsifies: 观察到 X', '---', '# T', '', 'Evidence: E0（draft 信念蒸馏）', ''].join('\n'));
      ok(cmdValidate(f).rc === 0, 'belief happy: epistemic: belief＋holds/falsifies 齐 → rc0');
      fs.writeFileSync(f, ['---', `id: ${stem}`, 'created_at: 2026-01-04', 'type: other', 'project: P',
        'summary: ok', 'tags: epi', 'epistemic: belief', 'status: draft', 'schema_version: 1', '---', '# T', ''].join('\n'));
      const resBelief = cmdValidate(f);
      ok(resBelief.rc === 1 && resBelief.out.includes('BELIEF_MISSING_FIELD') && resBelief.out.includes('"subject":"holds"')
        && resBelief.out.includes('"subject":"falsifies"'), 'belief failure: epistemic: belief 缺 holds/falsifies → BELIEF_MISSING_FIELD');
      fs.rmSync(f);
    }

    // cards：fixture store+events 四类卡／排除边界／确定性／无 proposals 目录空态
    {
      fs.writeFileSync(path.join(fixture, 'reuses.md'), [
        '# date | id | project | harness | outcome | note',
        '2026-01-05 | 20260101-090000-aaaa | P | opencode | helped | x',
      ].join('\n') + '\n');
      fs.writeFileSync(path.join(expDir, '20260101-130000-g002.md'),
        ['---', 'id: 20260101-130000-g002', 'created_at: 2026-01-05', 'type: tool', 'project: P',
          'summary: no reuse hit', 'tags: x', 'status: draft', 'schema_version: 1', '---', '# T', ''].join('\n'));
      const propDir = path.join(fixture, 'proposals');
      fs.mkdirSync(propDir);
      fs.writeFileSync(path.join(propDir, 'sublime-20260105-lexer.md'), '# lexer 修复\n\nverdict: pending\n');
      fs.writeFileSync(path.join(propDir, 'sublime-20260106-done.md'), '# 已裁决\n\nverdict: approved\n');
      const evFile = path.join(fixture, 'events.md');
      fs.writeFileSync(evFile, [
        '# fixture events',
        '20200101-090000 | 20200101-090000-01 | agent-experience | #0001-debt | promoted | human | r1.md',
        '20200102-090000 | 20200102-090000-01 | agent-experience | #0002-owed | promoted | human | r2.md',
        '20200103-090000 | 20200103-090000-01 | agent-experience | #0002-owed | outcome_verified | human | o.md',
        '20200104-090000 | 20200104-090000-01 | agent-experience | #0003-cnv | promoted | agent | r3.md  # canary',
        '20200104-100000 | 20200104-100000-01 | agent-experience | #0003-cnv | evidence_note | agent | s1  # canary 使用：评测点名',
      ].join('\n') + '\n');
      const c1 = cmdCards(fixture, evFile);
      const c2 = cmdCards(fixture, evFile);
      ok(c1.rc === 0 && c1.out === c2.out, 'cards happy: 两跑逐字节一致（确定性）');
      ok(['## canary 转全量', '## draft 确认', '## 升华提案', '## 欠账', '## 信念证据晋升'].every((h) => c1.out.includes(h)),
        'cards happy: 五类卡分节标题齐');
      ok(c1.out.includes('#0003-cnv') && c1.out.includes('20260101-090000-aaaa') && c1.out.includes('sublime-20260105-lexer.md'),
        'cards happy: canary 卡／命中 draft 卡／pending 提案卡在场');
      ok(c1.out.includes('#0001-debt') && !c1.out.includes('#0002-owed'),
        'cards happy: 欠账卡在场且有 outcome 者排除');
      ok(!c1.out.includes('20260101-130000-g002') && !c1.out.includes('sublime-20260106-done.md'),
        'cards happy: 无命中 draft 与 approved 提案排除');
      fs.rmSync(propDir, { recursive: true });
      const c3 = cmdCards(fixture, evFile);
      ok(c3.rc === 0 && (c3.out.match(/（零命中——本节空）/g) ?? []).length === 2,
        'cards 无目录: proposals/ 缺失 → sublime＋belief 两节空态 rc0 不 crash（belief 节空态合法）');
      fs.rmSync(path.join(expDir, '20260101-130000-g002.md'));
    }

    // #0025 第 5 类卡：belief＋Evidence E3 → 信念证据晋升卡在场且不入 draft 确认节
    {
      fs.writeFileSync(path.join(expDir, '20260101-140000-h003.md'),
        ['---', 'id: 20260101-140000-h003', 'created_at: 2026-01-05', 'type: other', 'project: P',
          'summary: belief card fixture', 'tags: belief', 'epistemic: belief', 'status: draft', 'schema_version: 1',
          'holds: ctx', 'falsifies: obs-x', '---', '# T', '', 'Evidence: E3（跨项目复用一次）', ''].join('\n'));
      fs.appendFileSync(path.join(fixture, 'reuses.md'), '2026-01-05 | 20260101-140000-h003 | P | opencode | helped | y\n');
      const evFile = path.join(fixture, 'events.md');
      const c4 = cmdCards(fixture, evFile);
      const secOf = (out, header) => {
        const i = out.indexOf(header);
        if (i === -1) return '';
        const rest = out.slice(i + header.length);
        const j = rest.indexOf('\n## ');
        return j === -1 ? rest : rest.slice(0, j);
      };
      const draftSec = secOf(c4.out, CARDS_SECTIONS.draft);
      const beliefSec = secOf(c4.out, CARDS_SECTIONS.belief);
      ok(c4.rc === 0 && beliefSec.includes('20260101-140000-h003') && beliefSec.includes('Evidence: E3'),
        'cards belief: E3 信念 → 信念证据晋升卡在场（id＋E 事件行）');
      ok(!draftSec.includes('20260101-140000-h003') && draftSec.includes('20260101-090000-aaaa'),
        'cards belief: 信念不入 draft 确认节（非信念 draft 照旧在场）');
      fs.rmSync(path.join(expDir, '20260101-140000-h003.md'));
      fs.writeFileSync(path.join(fixture, 'reuses.md'), [
        '# date | id | project | harness | outcome | note',
        '2026-01-05 | 20260101-090000-aaaa | P | opencode | helped | x',
      ].join('\n') + '\n');
    }

    // #0026 score：e-thresholds v0 机械实现（确定性两跑逐字节一致＋stdout-only＋空态）
    {
      fs.writeFileSync(path.join(fixture, 'skill-uses.md'), [
        '# date | skill | task | trigger | sections | anchors | note',
        '2026-01-06 | agent-experience | t1 | tr | SKILL.md | experiences/20260101-090000-aaaa.md | helped：x',
        '2026-01-06 | agent-experience | t2 | tr | SKILL.md | experiences/20260101-090000-aaaa.md | helped：x',
        '2026-01-06 | agent-experience | t3 | tr | SKILL.md | experiences/20260101-090000-aaaa.md | helped：x',
        '2026-01-06 | agent-experience | t4 | tr | SKILL.md | experiences/20260101-090000-aaaa.md | considered-but-not-used：y',
        '2026-01-06 | fire-and-poll | t5 | tr | S.md | experiences/20260101-090000-aaaa.md | helped：x',
        '2026-01-06 | zsh-profile | t6 | tr | S.md | experiences/20260101-090000-aaaa.md | counter：x',
        '2026-01-06 | zsh-profile | t7 | tr | S.md | experiences/20260101-090000-aaaa.md | counter：x',
      ].join('\n') + '\n');
      const digest = () => crypto.createHash('md5')
        .update(readOk(path.join(fixture, 'skill-uses.md'))).update(readOk(path.join(fixture, 'reuses.md'))).digest('hex');
      const before = digest();
      const evFile = path.join(fixture, 'events.md');
      const s1 = cmdScore(fixture, evFile);
      const s2 = cmdScore(fixture, evFile);
      ok(s1.rc === 0 && s1.out === s2.out, 'score 两跑逐字节一致（无时钟/随机/env 维度）');
      ok(s1.out.includes('agent-experience | helped=3 | counter=0 | opportunity=4 | verdict: promote'), 'score formula: helped≥3 → promote');
      ok(s1.out.includes('zsh-profile | helped=0 | counter=2 | opportunity=2 | verdict: revert'), 'score formula: counter≥2 → revert');
      ok(s1.out.includes('fire-and-poll | helped=1 | counter=0 | opportunity=1 | verdict: no-op'), 'score formula: n<3 → no-op');
      ok(s1.out.includes(`events: ${parseEvents(readOk(evFile)).length} rows（${evFile}）`), 'score events: 行数随 events 源打印');
      ok(digest() === before, 'score stdout-only: store 零写入');
      const emptyStore = path.join(fixture, 'empty-store');
      fs.mkdirSync(emptyStore);
      const se = cmdScore(emptyStore, evFile);
      ok(se.rc === 0 && se.out.includes('零数据行'), 'score 空态: 无 skill-uses.md → rc0 空态标记');
      fs.rmSync(emptyStore, { recursive: true });
    }

    // #0026 verify-anchors：sha（git cat-file -e）＋plain path＋foreign skip＋FNV-1a 抽样确定性
    {
      spawnSync('git', ['init', '--quiet', fixture], { stdio: 'ignore' });
      fs.writeFileSync(path.join(fixture, 'target-artifact.md'), 'artifact\n');
      const sha = spawnSync('git', ['hash-object', '-w', '--', path.join(fixture, 'target-artifact.md')],
        { cwd: fixture, encoding: 'utf8' }).stdout.trim();
      const dangling = 'b'.repeat(40);
      fs.writeFileSync(path.join(fixture, 'skill-uses.md'), [
        '# date | skill | task | trigger | sections | anchors | note',
        `2026-01-06 | agent-experience | t1 | tr | S.md | experiences/20260101-090000-aaaa.md;target-artifact.md@${sha} | helped：x`,
        `2026-01-06 | agent-experience | t2 | tr | S.md | gone.md@${dangling};foreign:other#main@${'a'.repeat(40)} | helped：x`,
      ].join('\n') + '\n');
      const v1 = cmdVerifyAnchors(fixture, 1);
      ok(v1.rc === 1 && v1.out.includes(`OK target-artifact.md@${sha}`) && v1.out.includes('OK experiences/20260101-090000-aaaa.md')
        && v1.out.includes(`VIOLATION UNRESOLVABLE_SHA gone.md@${dangling}`) && v1.out.includes('SKIP unverifiable-locally foreign:')
        && v1.out.includes('4 checked, 1 violations, 1 skipped（sample=1）'),
        'verify-anchors: sha 解析 OK＋plain OK＋悬空 sha 违例＋foreign 跳过（violation 即 rc1）');
      const v2 = cmdVerifyAnchors(fixture, 0.5);
      const v3 = cmdVerifyAnchors(fixture, 0.5);
      ok(v2.out === v3.out, 'verify-anchors: 抽样两跑输出一致（FNV-1a 确定性）');
      const nonRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-nonrepo-'));
      fs.writeFileSync(path.join(nonRepo, 'skill-uses.md'), [
        '# date | skill | task | trigger | sections | anchors | note',
        `2026-01-06 | agent-experience | t1 | tr | S.md | plain.md@${sha} | helped：x`,
      ].join('\n') + '\n');
      const v4 = cmdVerifyAnchors(nonRepo, 1);
      ok(v4.rc === 0 && v4.out.includes('SKIP unverifiable-locally plain.md@'), 'verify-anchors: store 非仓 → sha 锚 SKIP（不误报悬空）');
      fs.rmSync(nonRepo, { recursive: true, force: true });
      fs.rmSync(path.join(fixture, 'skill-uses.md'));
      fs.rmSync(path.join(fixture, 'target-artifact.md'));
    }

    // knowledge：跨层 query＋机械 lint（sidecar Phase 3；fixture 自带 knowledge root，不依赖 cwd）
    {
      const kroot = path.join(fixture, 'knowledge');
      fs.mkdirSync(path.join(kroot, 'modules'), { recursive: true });
      fs.writeFileSync(path.join(kroot, 'modules', 'auth.md'), '# Auth\n\nSee also: [cache](cache.md)\n');
      fs.writeFileSync(path.join(kroot, 'modules', 'cache.md'), '# Cache\n\ndma-buf 缓存条目\n');
      const idxText = [
        '# Knowledge Index', '', '## 模块列表', '',
        '| 模块 | 一句话描述 | 详细路径 |', '|------|-----------|----------|',
        '| auth | 登录态 | modules/auth.md |',
        '| cache | 缓存 | modules/cache.md |',
      ].join('\n') + '\n';
      fs.writeFileSync(path.join(kroot, 'knowledge-index.md'), idxText);
      fs.writeFileSync(path.join(kroot, 'log.md'), '# Knowledge Log\n');
      process.env.AE_KNOWLEDGE_PATH = kroot;
      ok(resolveKnowledgePath() === kroot, 'knowledge resolve: AE_KNOWLEDGE_PATH 覆盖优先');
      delete process.env.AE_KNOWLEDGE_PATH;
      let kq = cmdKnowledgeQuery(fixture, kroot, 'dma-buf');
      const parsed = JSON.parse(kq.out);
      ok(kq.rc === 0 && parsed.experiences.length === 1 && parsed.experiences[0].file.endsWith('20260101-090000-aaaa.md')
        && parsed.knowledge.length === 1 && parsed.knowledge[0].file.endsWith(path.join('modules', 'cache.md'))
        && parsed.knowledge[0].title === 'Cache' && parsed.knowledge_root === kroot,
        'knowledge query happy: 跨层双命中（experiences＋knowledge）且 knowledge_root 透明');
      kq = cmdKnowledgeQuery(fixture, null, 'dma-buf');
      const parsedNoRoot = JSON.parse(kq.out);
      ok(kq.rc === 0 && parsedNoRoot.knowledge.length === 0 && parsedNoRoot.knowledge_root === null
        && parsedNoRoot.experiences.length === 1,
        'knowledge query 无root: knowledge 层空＋knowledge_root=null（experiences 层照常）');
      kq = cmdKnowledgeQuery(fixture, kroot, 'zzz-no-such-token');
      const parsedZero = JSON.parse(kq.out);
      ok(kq.rc === 0 && parsedZero.experiences.length === 0 && parsedZero.knowledge.length === 0,
        'knowledge query zero: 双层零命中 → 空数组 rc0');
      let kl = cmdKnowledgeLint(kroot);
      ok(kl.rc === 0 && kl.out.includes('0 findings'), 'knowledge lint clean: 索引双向一致＋链接活 → rc0');
      // index header exempt: 模块列表外的表头/分隔行回归（Work repo knowledge-index 的 全局主题 表头被解析为索引行 → DEAD_INDEX_ENTRY 主题）
      {
        const ktopic = path.join(fixture, 'knowledge-topic');
        fs.mkdirSync(path.join(ktopic, 'modules'), { recursive: true });
        fs.writeFileSync(path.join(ktopic, 'modules', 'auth.md'), '# Auth\n');
        fs.writeFileSync(path.join(ktopic, 'log.md'), '# Knowledge Log\n');
        fs.writeFileSync(path.join(ktopic, 'knowledge-index.md'), [
          '# Knowledge Index', '', '## 全局主题', '',
          '| 主题 | 描述 | 路径 |', '| :--- | :---: | ---: |',   // 表头（首列 主题）＋冒号对齐分隔行
          '| 名称 | 描述 | 路径 |', '|------|------|---------|',  // 表头（首列中性，靠路径位列 路径 识别）＋破折号分隔行
          '| 主题 | 描述 | 备注 |',   // 表头（首列 主题、路径位列非表头字——钉首列判据）
          '', '## 模块列表', '',
          '| 模块 | 一句话描述 | 详细路径 |', '|------|-----------|----------|',
          '| auth | 登录态 | modules/auth.md |',
        ].join('\n') + '\n');
        const klt = cmdKnowledgeLint(ktopic);
        ok(klt.rc === 0 && klt.out.includes('0 findings'),
          'index header exempt: 全局主题表头与分隔行不再误报');
      }
      // parseIndexNames 双格式：coding-gates 14 行 bullet 索引（链接文本≠stem）曾全量 INDEX_GAP 假阳性——bullet 分支回归
      {
        fs.writeFileSync(path.join(kroot, 'modules', 'req-discipline.md'), '# Req Discipline\n');
        const bulletIdx = idxText + '- [req-gate 需求纪律](modules/req-discipline.md) — 测试即契约/微条目/req-check 门禁\n';
        const bnames = parseIndexNames(bulletIdx);
        ok(bnames.includes('req-discipline') && !bnames.includes('req-gate 需求纪律'),
          'parseIndexNames 双格式: coding-gates bullet 行链接文本≠stem → 键＝stem req-discipline（非链接文本）');
        ok(parseIndexNames('- [req-gate 需求纪律](modules/req-discipline.md#门禁) — 描述\n').join(',') === 'req-discipline',
          'parseIndexNames 双格式: #锚尾 target 截锚 → 键仍＝stem req-discipline（防 DEAD_INDEX_ENTRY 假阳性）');
        fs.writeFileSync(path.join(kroot, 'knowledge-index.md'), bulletIdx);
        const klb = cmdKnowledgeLint(kroot);
        ok(klb.rc === 0 && klb.out.includes('0 findings'),
          'parseIndexNames 双格式: bullet＋pipe 混排索引双向对账 → rc0（INDEX_GAP 假阳性消除）');
        fs.writeFileSync(path.join(kroot, 'knowledge-index.md'), idxText);   // 还原现场，后续 ghost 用例不受污染
        fs.rmSync(path.join(kroot, 'modules', 'req-discipline.md'));
      }
      fs.writeFileSync(path.join(kroot, 'modules', 'ghost.md'), '# Ghost\n'); // Tier 1 缺口：文件在、索引无行
      fs.writeFileSync(path.join(kroot, 'knowledge-index.md'), idxText + '| ghost-row | 无文件 | modules/ghost-row.md |\n');
      fs.writeFileSync(path.join(kroot, 'modules', 'auth.md'), '# Auth\n\nSee also: [gone](nope.md)\n');
      kl = cmdKnowledgeLint(kroot);
      ok(kl.rc === 1 && kl.out.includes('INDEX_GAP') && kl.out.includes('modules/ghost.md')
        && kl.out.includes('DEAD_INDEX_ENTRY') && kl.out.includes('ghost-row')
        && kl.out.includes('BROKEN_LINK') && kl.out.includes('nope.md') && kl.out.includes('3 findings'),
        'knowledge lint findings: 索引缺口＋死索引行＋断链 → rc1 逐项点名');
      fs.rmSync(path.join(kroot, 'modules', 'ghost.md'));
      fs.writeFileSync(path.join(kroot, 'knowledge-index.md'), idxText);
      fs.writeFileSync(path.join(kroot, 'modules', 'auth.md'), '# Auth\n\nSee also: [cache](cache.md)\n');
      fs.rmSync(path.join(kroot, 'log.md'));
      kl = cmdKnowledgeLint(kroot);
      ok(kl.rc === 1 && kl.out.includes('BOOTSTRAP_MISSING') && kl.out.includes('log.md'),
        'knowledge lint bootstrap: log.md 缺失 → BOOTSTRAP_MISSING rc1');
      // 借鉴 Source pin：页级 **Source:** 行（行首可带 '> '）出现即校验格式，无行不检查；hex=上游文件 sha256 前 12 位或上游 git short-sha
      {
        fs.writeFileSync(path.join(kroot, 'log.md'), '# Knowledge Log\n'); // 上块 bootstrap 用例删过 log.md，恢复后本块 lint 才能干净 rc0
        fs.writeFileSync(path.join(kroot, 'modules', 'borrow12.md'), '# B12\n\n**Source:** upstream/foo.py @ a1b2c3d4e5f6\n');
        fs.writeFileSync(path.join(kroot, 'knowledge-index.md'), idxText + '| borrow12 | 借鉴12位 | modules/borrow12.md |\n');
        kl = cmdKnowledgeLint(kroot);
        ok(kl.rc === 0 && kl.out.includes('0 findings'), 'borrow source pin: 合法 12 位 sha256 前缀 → rc0');
        fs.writeFileSync(path.join(kroot, 'modules', 'borrow40.md'), '# B40\n\n> **Source:** upstream/bar.ts @ ' + 'a'.repeat(40) + '\n');
        fs.writeFileSync(path.join(kroot, 'knowledge-index.md'), idxText + '| borrow12 | 借鉴12位 | modules/borrow12.md |\n| borrow40 | 借鉴40位 | modules/borrow40.md |\n');
        kl = cmdKnowledgeLint(kroot);
        ok(kl.rc === 0 && kl.out.includes('0 findings'), 'borrow source pin: 40 位全哈希＋引用前缀 → rc0');
        fs.writeFileSync(path.join(kroot, 'modules', 'borrow-bad.md'), '# BBad\n\n**Source:** some/path\n');
        fs.writeFileSync(path.join(kroot, 'knowledge-index.md'), idxText + '| borrow12 | 借鉴12位 | modules/borrow12.md |\n| borrow40 | 借鉴40位 | modules/borrow40.md |\n| borrow-bad | 借鉴坏例 | modules/borrow-bad.md |\n');
        kl = cmdKnowledgeLint(kroot);
        ok(kl.rc === 1 && kl.out.includes('BORROW_SOURCE_FMT'), 'borrow source pin: 缺 @ 哈希 → BORROW_SOURCE_FMT rc1');
        fs.rmSync(path.join(kroot, 'modules', 'borrow-bad.md'));   // 先清坏例再测围栏：防坏例 finding 拖累 rc0 断言
        fs.writeFileSync(path.join(kroot, 'modules', 'fence-doc.md'), '# FenceDoc\n\n```markdown\n**Source:** <upstream path> @ <hex>\n```\n\n**Source:** upstream/ok.py @ a1b2c3d4e5f6\n');
        fs.writeFileSync(path.join(kroot, 'knowledge-index.md'), idxText + '| borrow12 | 借鉴12位 | modules/borrow12.md |\n| borrow40 | 借鉴40位 | modules/borrow40.md |\n| fence-doc | 围栏示例 | modules/fence-doc.md |\n');
        kl = cmdKnowledgeLint(kroot);
        ok(kl.rc === 0 && kl.out.includes('0 findings'), 'borrow source pin: 围栏内模板示例行不校验，页外真实合法行仍过（终闸 B 册 W2）');
        for (const n of ['borrow12.md', 'borrow40.md', 'fence-doc.md']) fs.rmSync(path.join(kroot, 'modules', n));
        fs.writeFileSync(path.join(kroot, 'knowledge-index.md'), idxText);
      }
      // 多词中文查询：词元化 OR＋按命中词数降序（回归：整串字面匹配致多词恒空）
      fs.writeFileSync(path.join(kroot, 'modules', 'kw.md'), '# 委托\n\n广场委托协议页\n');
      fs.writeFileSync(path.join(kroot, 'modules', 'kwboth.md'), '# 缓存与委托\n\n缓存委托双词页\n');
      fs.writeFileSync(path.join(expDir, '20260101-090200-kwww.md'), [
        '---', 'id: 20260101-090200-kwww', 'created_at: 2026-01-01', 'type: tool', 'project: FixtureProj',
        'summary: 记忆检索多词修复（缓存）', 'tags: test', 'status: draft', 'schema_version: 1', '---',
        '# 记忆缓存', '', 'body', '',
      ].join('\n'));
      kq = cmdKnowledgeQuery(fixture, kroot, '缓存 委托');
      const parsedMulti = JSON.parse(kq.out);
      ok(parsedMulti.knowledge.length === 4 && parsedMulti.knowledge[0].file.endsWith('kwboth.md')
        && parsedMulti.experiences.length === 1,
        'knowledge query 多词中文: 词元 OR 双层命中且双词页排首位');
      cmdMark(fixture, '20260101-090200-kwww', 'superseded_by', '20260101-090500-bbbb');
      kq = cmdKnowledgeQuery(fixture, kroot, '缓存 委托');
      const parsedWarm = JSON.parse(kq.out);
      ok(parsedWarm.experiences.length === 0 && parsedWarm.knowledge.length === 4,
        'knowledge query 温层不变式: superseded 经单遍路径仍滤除（experiences 契约同 experienceHits）');
      kq = cmdKnowledgeQuery(fixture, kroot, '   ');
      const parsedBlank = JSON.parse(kq.out);
      ok(kq.rc === 0 && parsedBlank.experiences.length === 0 && parsedBlank.knowledge.length === 0,
        'knowledge query 纯空白: 无有效词元 → 双层空 rc0');

      // --scope 只读外仓：仓根/直指知识根两形态解析＋无效 rc1＋无值 rc2＋外仓树字节级不变（只读保证）
      {
        const foreign = path.join(fixture, 'foreign');
        const fkroot = path.join(foreign, 'docs', 'agents', 'knowledge');
        fs.mkdirSync(path.join(fkroot, 'modules'), { recursive: true });
        fs.writeFileSync(path.join(fkroot, 'modules', 'fpage.md'), '# Foreign Page\n\nforeign-pin 唯一词\n');
        fs.writeFileSync(path.join(fkroot, 'knowledge-index.md'), '# Knowledge Index\n\n| 模块 | 一句话描述 | 详细路径 |\n|------|-----------|----------|\n| fpage | 外仓页 | modules/fpage.md |\n');
        fs.writeFileSync(path.join(fkroot, 'log.md'), '# Knowledge Log\n');
        const treeDigest = (dir) => {
          const h = crypto.createHash('sha256');
          const walk = (d) => {
            for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
              const p2 = path.join(d, e.name);
              if (e.isDirectory()) walk(p2); else h.update(p2).update(fs.readFileSync(p2));
            }
          };
          walk(dir);
          return h.digest('hex');
        };
        const before = treeDigest(foreign);
        let sr = main(['--store', fixture, 'knowledge', 'query', 'foreign-pin', '--scope', foreign]);
        const ps1 = JSON.parse(sr.out);
        ok(sr.rc === 0 && ps1.knowledge_root === fkroot && ps1.knowledge.length === 1
          && ps1.knowledge[0].file.endsWith(path.join('modules', 'fpage.md')),
          'scope 仓根: <p>/docs/agents/knowledge 命中且 knowledge_root=解析根');
        sr = main(['--store', fixture, 'knowledge', 'query', 'foreign-pin', '--scope', fkroot]);
        ok(sr.rc === 0 && JSON.parse(sr.out).knowledge_root === fkroot, 'scope 直指: --scope 即知识根 → 原样解析');
        sr = main(['--store', fixture, 'knowledge', 'query', 'foreign-pin', '--scope=' + fkroot]);
        ok(sr.rc === 0 && JSON.parse(sr.out).knowledge_root === fkroot, 'scope 等号形式: --scope=<路径> 与空格形式同解析（终闸 B 册 W1）');
        sr = main(['--store', fixture, 'knowledge', 'query', 'x', '--scope', foreign, '--scope', foreign]);
        ok(sr.rc === 2, 'scope 重复旗标: 双 --scope → rc2 不静默错解析（终闸 B 册）');
        sr = main(['--store', fixture, 'knowledge', 'query', 'x', '--scope', path.join(fixture, 'no-such-dir')]);
        ok(sr.rc === 1 && sr.out.includes('--scope 无效'), 'scope 无效: 无知识根 → rc1 文案');
        sr = main(['--store', fixture, 'knowledge', 'query', 'x', '--scope']);
        ok(sr.rc === 2, 'scope 无值: 缺路径参数 → rc2');
        ok(treeDigest(foreign) === before, 'scope 只读: 查询前后外仓树逐文件 sha256 一致');
        sr = main(['--store', fixture, 'knowledge', 'query', 'dma-buf']);
        ok(sr.rc === 0,
          'scope 无旗标主路径: 裸 knowledge query 经 main 解析仍 rc0（回归 ocr R1：si=-1 误排关键词 → 恒 rc2 缺参数）');
        fs.mkdirSync(path.join(foreign, '.git'), { recursive: true }); // 标记目录使 foreign 成 git 根：钉 lint --scope 不写（终闸 C 册复现面）
        const dBefore = treeDigest(foreign);
        sr = main(['--store', fixture, 'knowledge', 'lint', '--scope', foreign]);
        ok(sr.rc === 0 && sr.out.includes('read-only') && treeDigest(foreign) === dBefore,
          'scope lint 只读: lint --scope 外仓跳过 auto-fix，树字节级不变');
        sr = main(['--store', fixture, 'knowledge', 'lint', '--scope', foreign, '--fix']);
        ok(sr.rc === 0 && sr.out.includes('read-only') && treeDigest(foreign) === dBefore,
          'lint --scope 只读优先: --fix 与 --scope 同给 → 只读优先 --fix 忽略，外仓树字节级不变');
        fs.rmSync(foreign, { recursive: true, force: true });
      }

      // Tier 1 union merge 规则（ensureUnionMergeRules，repoRoot＝自 kroot 上行首个含 .git 的目录）：
      // 生产布局夹具 <fixture>/repo/.git 标记目录＋repo/docs/agents/knowledge——断言 .gitattributes 落 repo 根而非 docs/agents
      {
        const repo = path.join(fixture, 'repo');
        fs.mkdirSync(path.join(repo, '.git'), { recursive: true }); // .git 标记目录（生产布局，非 git init）
        const kprod = path.join(repo, 'docs', 'agents', 'knowledge');
        fs.mkdirSync(kprod, { recursive: true });
        const ga = path.join(repo, '.gitattributes');
        fs.rmSync(ga, { force: true });
        const resCreate = ensureUnionMergeRules(kprod);
        const createText = fs.readFileSync(ga, 'utf8');
        ok(resCreate.appended.length === 2 && createText === UNION_MERGE_RULES.join('\n') + '\n'
          && !fs.existsSync(path.join(kprod, '..', '.gitattributes')),
          'union rule create: 无 .gitattributes 新建恰两行');
        const createBytes = fs.readFileSync(ga);
        const resRe = ensureUnionMergeRules(kprod);
        const idemCreate = resRe.appended.length === 0 && fs.readFileSync(ga).equals(createBytes);
        const lfsLines = [
          'data/icons/** filter=lfs diff=lfs merge=lfs -text',
          'assets/**/*.bin filter=lfs diff=lfs merge=lfs -text',
          'media/*.psd filter=lfs diff=lfs merge=lfs -text',
        ];
        fs.writeFileSync(ga, lfsLines.join('\n') + '\n');
        const resAppend = ensureUnionMergeRules(kprod);
        const afterLines = fs.readFileSync(ga, 'utf8').split('\n');
        ok(resAppend.appended.length === 2 && afterLines.filter(Boolean).length === 5
          && lfsLines.every((l, i) => afterLines[i] === l),
          'union rule append: LFS 行逐字保留仅追加缺失');
        fs.writeFileSync(ga, [
          '*.bin filter=lfs diff=lfs merge=lfs -text',
          `${UNION_MERGE_RULES[0]}\r`,
          '*.png filter=lfs diff=lfs merge=lfs -text',
          UNION_MERGE_RULES[1],
        ].join('\n') + '\n');
        const seedBytes = fs.readFileSync(ga);
        const resIdem = ensureUnionMergeRules(kprod);
        const idemSeed = resIdem.appended.length === 0 && fs.readFileSync(ga).equals(seedBytes);
        ok(idemCreate && idemSeed, 'union rule idempotent: 二次运行零改字节');

        // B 册终闸回归：既有内容非 UTF-8 字节保真；写失败（.gitattributes 为目录）降级不崩
        fs.writeFileSync(ga, Buffer.from('# \xc4\xe3\xba\xc3 GBK\n*.bin filter=lfs diff=lfs merge=lfs -text\n', 'latin1'));
        const gbkSeed = fs.readFileSync(ga);
        const resBin = ensureUnionMergeRules(kprod);
        const afterBin = fs.readFileSync(ga);
        ok(resBin.appended.length === 2 && afterBin.subarray(0, gbkSeed.length).equals(gbkSeed)
          && afterBin.subarray(gbkSeed.length).toString('utf8') === `${UNION_MERGE_RULES.join('\n')}\n`,
          'union rule bytes: 非 UTF-8 既有内容字节保真仅追加');
        fs.rmSync(ga);
        fs.mkdirSync(ga);
        ok(ensureUnionMergeRules(kprod).appended.length === 0, 'union rule degrade: .gitattributes 非常规文件（目录）→ 不崩且零追加');
        fs.rmSync(ga, { recursive: true, force: true });

        // 裁定 B：上行到底无 .git → 保守跳过（零写入），lint 行 skipped 且 rc 不变
        const nogit = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-nogit-'));
        const knogit = path.join(nogit, 'knowledge');
        fs.mkdirSync(path.join(knogit, 'modules'), { recursive: true });
        fs.writeFileSync(path.join(knogit, 'knowledge-index.md'), idxText);
        fs.writeFileSync(path.join(knogit, 'log.md'), '# Knowledge Log\n');
        fs.writeFileSync(path.join(knogit, 'modules', 'auth.md'), '# Auth\n');
        fs.writeFileSync(path.join(knogit, 'modules', 'cache.md'), '# Cache\n');
        const skipRes = ensureUnionMergeRules(knogit);
        const klSkip = cmdKnowledgeLint(knogit, true);   // 显式 fix：测 no-git-root 跳过分支（默认已只读，不走此分支）
        ok(skipRes.appended.length === 0 && !fs.existsSync(path.join(nogit, '.gitattributes'))
          && klSkip.rc === 0 && klSkip.out.includes('union merge rule: skipped (no git root)'),
          'union rule skip: 上行无 .git → 跳过零写入且 lint rc 不变');
        fs.rmSync(nogit, { recursive: true, force: true });

        // lint 默认只读（--fix opt-in）：自有仓（真 .git＋缺 union 规则）默认调用零写入、findings 照报；显式 --fix 经 dispatch 才落盘
        const rrepo = path.join(fixture, 'ro-repo');
        spawnSync('git', ['init', '--quiet', rrepo], { stdio: 'ignore' });
        const rk = path.join(rrepo, 'docs', 'agents', 'knowledge');
        fs.mkdirSync(path.join(rk, 'modules'), { recursive: true });
        fs.writeFileSync(path.join(rk, 'knowledge-index.md'), idxText);
        fs.writeFileSync(path.join(rk, 'log.md'), '# Knowledge Log\n');
        fs.writeFileSync(path.join(rk, 'modules', 'auth.md'), '# Auth\n');
        fs.writeFileSync(path.join(rk, 'modules', 'cache.md'), '# Cache\n');
        fs.writeFileSync(path.join(rk, 'modules', 'ghost.md'), '# Ghost\n');   // 缺索引行 → findings 照报
        const klRo = cmdKnowledgeLint(rk);
        ok(klRo.rc === 1 && klRo.out.includes('INDEX_GAP') && klRo.out.includes('skipped (read-only)')
          && !fs.existsSync(path.join(rrepo, '.gitattributes')),
          'lint 默认只读: 自有仓缺 union 规则默认调用零写入（.gitattributes 不落盘）且 findings 照报');
        const kpSaved = process.env.AE_KNOWLEDGE_PATH;
        process.env.AE_KNOWLEDGE_PATH = rk;
        let srFix;
        try {
          srFix = main(['--store', fixture, 'knowledge', 'lint', '--fix']);
        } finally {   // 同 GIT_CONFIG_GLOBAL 恢复模式（try/finally）；undefined 赋值会铸成 "undefined" 串，须 delete
          if (kpSaved === undefined) delete process.env.AE_KNOWLEDGE_PATH; else process.env.AE_KNOWLEDGE_PATH = kpSaved;
        }
        ok(srFix.rc === 1 && srFix.out.includes('appended(') && fs.existsSync(path.join(rrepo, '.gitattributes')),
          'lint --fix 显式修复: dispatch 显式旗标才落 union 规则（findings 照报不阻修复）');
        ok(main(['--store', fixture, 'knowledge', 'lint', '--fix=true']).rc === 2,
          'lint --fix 等号形式: --fix=true 未识别 → rc2 不静默只读（防静默错解析）');
        fs.rmSync(rrepo, { recursive: true, force: true });

        // 范围 A 自动 commit：真 git init 夹具——追加成功恰 1 commit、subject 严格相等、只含 .gitattributes、二次 lint 零新 commit
        const grepo = path.join(fixture, 'autocommit-repo');
        spawnSync('git', ['init', '--quiet', grepo], { stdio: 'ignore' });
        const gk = path.join(grepo, 'docs', 'agents', 'knowledge');
        fs.mkdirSync(path.join(gk, 'modules'), { recursive: true });
        fs.writeFileSync(path.join(gk, 'knowledge-index.md'), idxText);
        fs.writeFileSync(path.join(gk, 'log.md'), '# Knowledge Log\n');
        fs.writeFileSync(path.join(gk, 'modules', 'auth.md'), '# Auth\n');
        fs.writeFileSync(path.join(gk, 'modules', 'cache.md'), '# Cache\n');
        const gitEnvKeys = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'];
        const gitEnvSaved = Object.fromEntries(gitEnvKeys.map((k) => [k, process.env[k]]));
        Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.t' });
        try {
          const gout = (args) => (spawnSync('git', ['-C', grepo, ...args], { encoding: 'utf8' }).stdout || '').trim();
          const klAuto1 = cmdKnowledgeLint(gk, true);   // 显式 fix：auto-fix 副作用（自动 commit）只在 opt-in 路径测
          const autoOk = klAuto1.rc === 0 && gout(['rev-list', '--count', 'HEAD']) === '1'
            && gout(['log', '-1', '--format=%s']) === 'chore: add union merge driver for append-only knowledge files'
            && gout(['show', 'HEAD', '--name-only', '--format=']) === '.gitattributes'
            && gout(['show', 'HEAD:.gitattributes']).split('\n').filter((l) => l.includes('merge=union')).length === 2;
          const klAuto2 = cmdKnowledgeLint(gk, true);
          ok(autoOk && klAuto2.rc === 0 && !klAuto2.out.includes('appended(') && gout(['rev-list', '--count', 'HEAD']) === '1',
            'union rule autocommit: 追加成功恰 1 commit（subject/pathspec/两行规则）且二次 lint 零新 commit');
        } finally {
          gitEnvKeys.forEach((k) => { if (gitEnvSaved[k] === undefined) delete process.env[k]; else process.env[k] = gitEnvSaved[k]; });
        }

        // B1 回归：无 identity（CI 常态）→ ident 探针先行降级，零新 commit 且零暂存区残留（add 前拦截）
        const nrepo = path.join(fixture, 'noident-repo');
        spawnSync('git', ['init', '--quiet', nrepo], { stdio: 'ignore' });
        spawnSync('git', ['-C', nrepo, 'config', 'user.useConfigOnly', 'true'], { stdio: 'ignore' });
        const nk = path.join(nrepo, 'docs', 'agents', 'knowledge');
        fs.mkdirSync(path.join(nk, 'modules'), { recursive: true });
        fs.writeFileSync(path.join(nk, 'knowledge-index.md'), idxText);
        fs.writeFileSync(path.join(nk, 'log.md'), '# Knowledge Log\n');
        fs.writeFileSync(path.join(nk, 'modules', 'auth.md'), '# Auth\n');
        fs.writeFileSync(path.join(nk, 'modules', 'cache.md'), '# Cache\n');
        const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
        process.env.GIT_CONFIG_GLOBAL = '/dev/null';
        gitEnvKeys.forEach((k) => delete process.env[k]);
        try {
          const kln = cmdKnowledgeLint(nk, true);   // 显式 fix：noident 降级分支只在 opt-in 路径测
          const staged = (spawnSync('git', ['-C', nrepo, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).stdout || '').trim();
          const hasHead = spawnSync('git', ['-C', nrepo, 'rev-parse', '--verify', '--quiet', 'HEAD'], { encoding: 'utf8' }).status === 0;
          ok(kln.rc === 0 && kln.out.includes('appended') && staged === '' && !hasHead,
            'union rule noident: 无 identity → 零新 commit 且零暂存区残留（ident 探针先降级）');
        } finally {
          if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
          gitEnvKeys.forEach((k) => { if (gitEnvSaved[k] === undefined) delete process.env[k]; else process.env[k] = gitEnvSaved[k]; });
        }
      }
    }

    // supersede/promote：标记写入＋幂等＋查询滤除＋标记后 validate 仍过（warm-supersede-marking）
    r = cmdMark(fixture, '20260101-090000-aaaa', 'superseded_by', '20260101-090500-bbbb');
    ok(r.rc === 0, 'supersede: superseded_by 写入 rc0');
    ok(cmdMark(fixture, '20260101-090000-aaaa', 'superseded_by', '20260101-090500-bbbb').rc === 0, 'supersede: 幂等重标 rc0');
    ok(cmdMark(fixture, '20260101-090500-bbbb', 'promoted_to', 'docs/agents/knowledge#dma').rc === 0, 'promote: promoted_to 写入 rc0');
    ok(cmdMark(fixture, 'no-such-id', 'superseded_by', 'x').rc === 2, 'supersede: 不存在 id rc2');
    ok(!experienceHits(fixture, 'dma-buf').some((h) => h.file.endsWith('aaaa.md')), 'query: superseded 条目默认滤除');
    ok(!experienceHits(fixture, 'legacy').some((h) => h.file.endsWith('bbbb.md')), 'query: promoted 条目默认滤除');
    ok(cmdValidate(path.join(expDir, '20260101-090000-aaaa.md')).rc === 0, 'validate: 标记后仍过（新键单行平面）');

    // ---- syncStore（capture 自动同步，ag-db8fdb）：双 clone 夹具——origin bare + A/B 两侧 ----
    {
      const mkLab = () => {
        const lab = path.join(fixture, `sync-lab-${crypto.randomBytes(3).toString('hex')}`);
        fs.mkdirSync(lab);
        const g = (dir, args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
        const origin = path.join(lab, 'origin.git');
        const A = path.join(lab, 'A');
        const B = path.join(lab, 'B');
        spawnSync('git', ['init', '--quiet', '--bare', origin], { stdio: 'ignore' });
        spawnSync('git', ['clone', '--quiet', origin, A], { stdio: 'ignore' });
        g(A, ['config', 'user.name', 't']);
        g(A, ['config', 'user.email', 't@t.t']);
        const expMd = (id, project = 'SyncLab') => ['---', `id: ${id}`, 'created_at: 2026-01-01', 'type: debug', `project: ${project}`, 'summary: sync fixture record', 'tags: sync', 'status: draft', 'schema_version: 1', '---', '# sync fixture', ''].join('\n');
        const commitAll = (dir, msg) => { g(dir, ['add', '-A']); g(dir, ['commit', '--quiet', '-m', msg]); };
        fs.mkdirSync(path.join(A, 'experiences'));
        fs.writeFileSync(path.join(A, 'experiences', '20260101-090000-aaaa.md'), expMd('20260101-090000-aaaa'));
        fs.writeFileSync(path.join(A, 'INDEX.md'), [...INDEX_HEADER, '20260101-090000-aaaa | 2026-01-01 | debug | SyncLab | sync fixture record | sync'].join('\n') + '\n');
        fs.writeFileSync(path.join(A, 'reuses.md'), '# date | id | project | harness | outcome | note\n');
        commitAll(A, 'seed');
        g(A, ['push', '--quiet', '-u', 'origin', 'HEAD']);
        spawnSync('git', ['clone', '--quiet', origin, B], { stdio: 'ignore' });
        g(B, ['config', 'user.name', 't']);
        g(B, ['config', 'user.email', 't@t.t']);
        const BR = (g(A, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout || '').trim();
        const indexRows = (dir) => (readOk(path.join(dir, 'INDEX.md')) ?? '').split('\n').filter((l) => /^20/.test(l));
        return { lab, g, A, B, BR, expMd, commitAll, indexRows };
      };
      const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = '/dev/null'; // 屏蔽真机全局 git 配置（评测夹具确定性，沿 union rule 夹具范式）
      // guard 链：非 git store
      const nogit = path.join(fixture, 'sync-nogit');
      fs.mkdirSync(nogit);
      let v = syncStore(nogit);
      ok(v.mode === 'skipped' && v.reason === 'no-git' && v.pushed === false, 'sync guard: 非 git store → skipped no-git');
      // guard 链：无 upstream
      const nou = path.join(fixture, 'sync-nou');
      spawnSync('git', ['init', '--quiet', nou], { stdio: 'ignore' });
      spawnSync('git', ['-C', nou, 'config', 'user.name', 't'], { stdio: 'ignore' });
      spawnSync('git', ['-C', nou, 'config', 'user.email', 't@t.t'], { stdio: 'ignore' });
      fs.writeFileSync(path.join(nou, 'x.md'), 'x\n');
      spawnSync('git', ['-C', nou, 'add', '-A'], { stdio: 'ignore' });
      spawnSync('git', ['-C', nou, 'commit', '--quiet', '-m', 'x'], { stdio: 'ignore' });
      v = syncStore(nou);
      ok(v.mode === 'skipped' && v.reason === 'no-upstream', 'sync guard: 无 upstream → skipped');
      const l1 = mkLab();
      // guard 链：SM_SYNC=off
      const savedSync = process.env.SM_SYNC;
      process.env.SM_SYNC = 'off';
      v = syncStore(l1.A);
      ok(v.mode === 'skipped' && v.reason === 'sm-sync-off', 'sync guard: SM_SYNC=off → skipped');
      if (savedSync === undefined) delete process.env.SM_SYNC; else process.env.SM_SYNC = savedSync;
      // guard 链：detached HEAD
      l1.g(l1.A, ['checkout', '--quiet', '--detach', 'HEAD']);
      v = syncStore(l1.A);
      ok(v.mode === 'skipped' && v.reason === 'detached', 'sync guard: detached HEAD → skipped');
      l1.g(l1.A, ['checkout', '--quiet', l1.BR]);
      // 无冲突快路径：对端直 commit 推 origin（experiences+INDEX 行追加在 aaaa 之后）；A 本地领先
      //（INDEX 行插在 aaaa 之前——两侧落不同 hunk 干净合并，INDEX 与 experiences 集合保持 regen 一致）
      fs.writeFileSync(path.join(l1.B, 'experiences', '20270101-090500-bbbb.md'), l1.expMd('20270101-090500-bbbb'));
      fs.writeFileSync(path.join(l1.B, 'INDEX.md'), [...INDEX_HEADER, '20260101-090000-aaaa | 2026-01-01 | debug | SyncLab | sync fixture record | sync', '20270101-090500-bbbb | 2026-01-01 | debug | SyncLab | sync fixture record | sync'].join('\n') + '\n');
      l1.commitAll(l1.B, 'peer capture commit');
      l1.g(l1.B, ['push', '--quiet', 'origin', l1.BR]);
      fs.writeFileSync(path.join(l1.A, 'experiences', '20250101-091000-cccc.md'), l1.expMd('20250101-091000-cccc'));
      fs.writeFileSync(path.join(l1.A, 'INDEX.md'), [...INDEX_HEADER, '20250101-091000-cccc | 2026-01-01 | debug | SyncLab | sync fixture record | sync', '20260101-090000-aaaa | 2026-01-01 | debug | SyncLab | sync fixture record | sync'].join('\n') + '\n');
      l1.commitAll(l1.A, 'local ahead');
      v = syncStore(l1.A);
      const logS = l1.g(l1.A, ['log', '--format=%s', l1.BR]).stdout || '';
      ok(v.mode === 'synced' && v.pushed === true, 'sync fast path: 双侧推进 → synced pushed:true');
      ok(logS.includes('peer capture commit') && logS.includes('local ahead'), 'sync fast path: A HEAD 含双方提交');
      ok(!/^<{7}|^>{7}/m.test(l1.g(l1.A, ['log', '-p']).stdout || ''), 'sync fast path: log 无冲突标记');
      ok(cmdIndexCheck(l1.A).rc === 0, 'sync fast path: index --check 恒绿');
      ok((l1.g(l1.A, ['status', '--porcelain']).stdout || '').trim() === '', 'sync fast path: 同步后 store 全净');
      ok(usage().includes('  sync '), 'sync CLI: usage 文本含 sync 子命令');
      // ---- 机械冲突策略四场景（Task 2）：a 仅 INDEX 撞 / b 仅 reuses 撞 / c 同 id experiences 撞 / d 混撞 ----
      const row = (id) => `${id} | 2026-01-01 | debug | SyncLab | sync fixture record | sync`;
      const ruse = (d, note) => `${d} | 20260101-090000-aaaa | SyncLab | opencode | helped | ${note}\n`;
      const la = mkLab();
      fs.appendFileSync(path.join(la.B, 'INDEX.md'), `${row('20270101-090500-bbbb')}\n`);
      fs.writeFileSync(path.join(la.B, 'experiences', '20270101-090500-bbbb.md'), la.expMd('20270101-090500-bbbb'));
      la.commitAll(la.B, 'B index row'); la.g(la.B, ['push', '--quiet', 'origin', la.BR]);
      fs.appendFileSync(path.join(la.A, 'INDEX.md'), `${row('20250101-091000-cccc')}\n`);
      fs.writeFileSync(path.join(la.A, 'experiences', '20250101-091000-cccc.md'), la.expMd('20250101-091000-cccc'));
      la.commitAll(la.A, 'A index row');
      v = syncStore(la.A);
      const laRows = la.indexRows(la.A).join('\n');
      ok(v.mode === 'synced' && v.pushed === true, 'sync conflict a: 仅 INDEX 撞 → regen 后 synced');
      ok(laRows.includes('20270101-090500-bbbb') && laRows.includes('20250101-091000-cccc'), 'sync conflict a: 双方条目行全在');
      ok(cmdIndexCheck(la.A).rc === 0, 'sync conflict a: index --check 恒绿');
      const lb = mkLab();
      fs.appendFileSync(path.join(lb.B, 'reuses.md'), ruse('2026-01-06', 'b-side'));
      lb.commitAll(lb.B, 'B reuse row'); lb.g(lb.B, ['push', '--quiet', 'origin', lb.BR]);
      fs.appendFileSync(path.join(lb.A, 'reuses.md'), ruse('2026-01-05', 'a-side'));
      lb.commitAll(lb.A, 'A reuse row');
      v = syncStore(lb.A);
      const ru = readOk(path.join(lb.A, 'reuses.md')) ?? '';
      ok(v.mode === 'synced', 'sync conflict b: 仅 reuses 撞 → union 后 synced');
      ok(ru.includes('a-side') && ru.includes('b-side'), 'sync conflict b: 两侧行全保留');
      ok(!/^<{7}|^={7}|^>{7}/m.test(ru), 'sync conflict b: 无行首冲突标记');
      const lc = mkLab();
      fs.writeFileSync(path.join(lc.B, 'experiences', '20260101-090000-aaaa.md'), lc.expMd('20260101-090000-aaaa').replace('sync fixture record', 'B rewrote body'));
      lc.commitAll(lc.B, 'B rewrite aaaa'); lc.g(lc.B, ['push', '--quiet', 'origin', lc.BR]);
      fs.writeFileSync(path.join(lc.A, 'experiences', '20260101-090000-aaaa.md'), lc.expMd('20260101-090000-aaaa').replace('sync fixture record', 'A rewrote body'));
      lc.commitAll(lc.A, 'A rewrite aaaa');
      const lcHead = (lc.g(lc.A, ['rev-parse', 'HEAD']).stdout || '').trim();
      v = syncStore(lc.A);
      ok(v.mode === 'local-only' && v.pushed === false, 'sync conflict c: 同 id experiences 撞 → abort local-only');
      ok(!fs.existsSync(path.join(lc.A, '.git', 'rebase-merge')) && !fs.existsSync(path.join(lc.A, '.git', 'rebase-apply')), 'sync conflict c: 无 rebase 残留');
      ok(((lc.g(lc.A, ['rev-parse', 'HEAD']).stdout || '').trim()) === lcHead, 'sync conflict c: 原 HEAD 不变');
      const ld = mkLab();
      fs.appendFileSync(path.join(ld.B, 'INDEX.md'), `${row('20270101-090500-bbbb')}\n`);
      fs.appendFileSync(path.join(ld.B, 'reuses.md'), ruse('2026-01-06', 'b-side'));
      ld.commitAll(ld.B, 'B mixed'); ld.g(ld.B, ['push', '--quiet', 'origin', ld.BR]);
      fs.appendFileSync(path.join(ld.A, 'INDEX.md'), `${row('20250101-091000-cccc')}\n`);
      fs.appendFileSync(path.join(ld.A, 'reuses.md'), ruse('2026-01-05', 'a-side'));
      ld.commitAll(ld.A, 'A mixed');
      const ldHead = (ld.g(ld.A, ['rev-parse', 'HEAD']).stdout || '').trim();
      v = syncStore(ld.A);
      ok(v.mode === 'local-only', 'sync conflict d: INDEX+reuses 混撞 → abort');
      ok(!fs.existsSync(path.join(ld.A, '.git', 'rebase-merge')) && ((ld.g(ld.A, ['rev-parse', 'HEAD']).stdout || '').trim()) === ldHead, 'sync conflict d: 无残留且 HEAD 不变');
      // ---- capture 挂载 + 竞态/超时（Task 3）：e capture 尾行 sync: / f dirty 收放 / g push 竞态恰一轮 / h 无 .git 静默 / i 解耦 / 锁互斥 ----
      const draftMd = (id, sum) => ['---', `id: ${id}`, 'created_at: 2026-01-01', 'type: tool', 'project: SyncLab', `summary: ${sum}`, 'tags: capture-e2e', 'status: draft', 'schema_version: 1', '---', '# capture e2e', '', 'body', ''].join('\n');
      const mkDraft = (name, id, sum) => { const p = path.join(fixture, name); fs.writeFileSync(p, draftMd(id, sum)); return p; };
      const peerAhead = (lab) => { lab.g(lab.B, ['commit', '--quiet', '--allow-empty', '-m', 'peer ahead']); lab.g(lab.B, ['push', '--quiet', 'origin', lab.BR]); };
      const le = mkLab();
      peerAhead(le); // A 落后场景：capture 落盘后 auto-sync 收敛对端
      let r = cmdCapture(le.A, mkDraft('draft-e.md', '20260101-092000-eeee', 'capture e2e draft e'));
      ok(r.rc === 0 && (r.err ?? '').includes('sync: synced'), 'capture sync e: A 落后 capture exit 0 且 stderr 尾行 sync: synced');
      const lf = mkLab();
      peerAhead(lf);
      fs.appendFileSync(path.join(lf.A, 'reuses.md'), ruse('2026-01-07', 'dirty in flight\n'));
      v = syncStore(lf.A);
      const lfSt = (lf.g(lf.A, ['status', '--porcelain']).stdout || '').split('\n');
      ok(v.mode === 'synced' && (readOk(path.join(lf.A, 'reuses.md')) ?? '').includes('dirty in flight'), 'sync dirty f: autostash 收放后 synced 且内容原样');
      ok(lfSt.some((l) => l === ' M reuses.md'), 'sync dirty f: dirty 文件仍未暂存');
      const mkHook = (lab, times) => {
        const hdir = path.join(lab.lab, 'hooks');
        fs.mkdirSync(hdir, { recursive: true });
        fs.writeFileSync(path.join(hdir, 'pre-push'), `#!/bin/sh\nc=$(cat ${lab.lab}/count 2>/dev/null || echo 0); [ "$c" -ge ${times} ] && exit 0\necho $((c+1)) > ${lab.lab}/count\nexit 1\n`);
        fs.chmodSync(path.join(hdir, 'pre-push'), 0o755);
        fs.writeFileSync(path.join(lab.lab, 'count'), '0');
        lab.g(lab.A, ['config', 'core.hooksPath', hdir]);
      };
      const lg = mkLab();
      mkHook(lg, 1); // 首推必败（模拟非 FF 竞态拒绝），重试轮放行 → 恰重试一轮后 synced
      peerAhead(lg);
      fs.appendFileSync(path.join(lg.A, 'reuses.md'), ruse('2026-01-08', 'local g\n'));
      lg.commitAll(lg.A, 'A local g');
      v = syncStore(lg.A);
      ok(v.mode === 'synced' && v.pushed === true && (readOk(path.join(lg.lab, 'count')) ?? '').trim() === '1', 'sync race g: 首推败重试一轮后 synced');
      const lgLog = lg.g(lg.A, ['log', '--format=%s', lg.BR]).stdout || '';
      ok(lgLog.includes('peer ahead') && lgLog.includes('A local g'), 'sync race g: 双方提交齐');
      const lh = mkLab();
      mkHook(lh, 99); // 恒败 → 恰一轮后放弃 push-race
      peerAhead(lh);
      lh.commitAll(lh.A, 'A local h');
      v = syncStore(lh.A);
      ok(v.mode === 'local-only' && v.reason === 'push-race', 'sync race g: 恒败恰一轮放弃 push-race');
      ok((lh.g(lh.A, ['log', '--format=%s', lh.BR]).stdout || '').includes('peer ahead'), 'sync race g: 放弃后对端提交已在本地');
      const ngCap = path.join(fixture, 'sync-nogit-cap');
      r = cmdCapture(ngCap, mkDraft('draft-h.md', '20260101-093000-beaf', 'capture e2e draft h'));
      ok(r.rc === 0 && !(r.err ?? '').includes('sync: '), 'capture sync h: 无 .git store capture 正常且 stderr 无 sync 行');
      const li = mkLab();
      const origSync = syncStore;
      syncStore = () => { throw new Error('boom'); }; // 解耦钉：sync 内部抛错不得传染 capture
      r = cmdCapture(li.A, mkDraft('draft-i.md', '20260101-094000-d00d', 'capture e2e draft i'));
      syncStore = origSync;
      ok(r.rc === 0 && (r.err ?? '').includes('sync: local-only error'), 'capture sync i: sync 抛错不影响 capture exit 0');
      // ---- 预检闸对立处置 conflicts-with：未申报 → rc2 处置行＋store 零接触；申报 → 豁免入库 rc0 ----
      {
        const gstore = path.join(fixture, 'gate-store');
        fs.mkdirSync(path.join(gstore, 'experiences'), { recursive: true });
        fs.writeFileSync(path.join(gstore, 'experiences', '20260101-090000-aa10.md'), [
          '---', 'id: 20260101-090000-aa10', 'created_at: 2026-01-01', 'type: tool', 'project: GateProj',
          'summary: 既有缓存策略记录', 'tags: gate-x', 'status: draft', 'schema_version: 1', '---', '# 既有', '', 'body', '',
        ].join('\n'));
        const gDraft = (name, extra) => {
          const p = path.join(fixture, name);
          fs.writeFileSync(p, [
            '---', 'id: 20260101-100000-bb10', 'created_at: 2026-01-02', 'type: tool', 'project: GateProj',
            'summary: 缓存策略新记录', 'tags: gate-x', 'status: draft', 'schema_version: 1',
            ...extra, '---', '# 新记录', '', 'body', '',
          ].join('\n'));
          return p;
        };
        let g = cmdCapture(gstore, gDraft('draft-gate1.md', []));
        ok(g.rc === 2 && (g.err ?? '').includes('conflicts-with')
          && !fs.existsSync(path.join(gstore, 'experiences', '20260101-100000-bb10.md')),
          'gate conflicts-with: 未申报对立命中 → rc2 处置行且 store 零接触');
        g = cmdCapture(gstore, gDraft('draft-gate2.md', ['conflicts-with: 20260101-090000-aa10']));
        ok(g.rc === 0 && fs.existsSync(path.join(gstore, 'experiences', '20260101-100000-bb10.md')),
          'gate conflicts-with: 草稿申报对立链 → 豁免入库 rc0');
        fs.rmSync(gstore, { recursive: true, force: true });
        fs.rmSync(path.join(fixture, 'draft-gate1.md'), { force: true });
        fs.rmSync(path.join(fixture, 'draft-gate2.md'), { force: true });
      }
      const busyFile = path.join(fixture, 'sync-busy-file'); // store 路径是普通文件 → 抢锁失败 → lock-busy 降级（守卫分支）
      fs.writeFileSync(busyFile, 'x');
      const lockV = JSON.parse(cmdSync(busyFile).out);
      ok(lockV.mode === 'local-only' && lockV.reason === 'lock-busy', 'sync lock: 锁不可用 → lock-busy 降级');
      // ---- R1 修复回归（终闸 B 册 finding 1/2）----
      const lw = mkLab();
      fs.appendFileSync(path.join(lw.B, 'INDEX.md'), `${row('20270101-090500-bbbb')}\n`);
      fs.writeFileSync(path.join(lw.B, 'experiences', '20270101-090500-bbbb.md'), lw.expMd('20270101-090500-bbbb'));
      lw.commitAll(lw.B, 'B index row 2'); lw.g(lw.B, ['push', '--quiet', 'origin', lw.BR]);
      fs.mkdirSync(path.join(lw.A, 'experiences', '20260101-090100-zz99.md')); // git 看不见的目录条目 → regen parseFile(null) 必炸
      fs.appendFileSync(path.join(lw.A, 'INDEX.md'), `${row('20250101-091000-cccc')}\n`);
      lw.commitAll(lw.A, 'A index row 2');
      const lwHead = (lw.g(lw.A, ['rev-parse', 'HEAD']).stdout || '').trim();
      v = syncStore(lw.A);
      ok(v.mode === 'local-only' && v.reason === 'conflict', 'sync r1: regen 写入段炸 → abort local-only（异常不再穿透留半截）');
      ok(!fs.existsSync(path.join(lw.A, '.git', 'rebase-merge')), 'sync r1: 无 rebase 残留（detached 静默死亡链已断）');
      ok(((lw.g(lw.A, ['rev-parse', 'HEAD']).stdout || '').trim()) === lwHead, 'sync r1: 原 HEAD 不变');
      const lh2 = mkLab();
      const hdir2 = path.join(lh2.lab, 'hooks2');
      fs.mkdirSync(hdir2, { recursive: true });
      fs.writeFileSync(path.join(hdir2, 'pre-push'), '#!/bin/sh\nsleep 12\nexit 0\n'); // 慢 push 持锁 12s > 10s 陈旧阈值
      fs.chmodSync(path.join(hdir2, 'pre-push'), 0o755);
      lh2.g(lh2.A, ['config', 'core.hooksPath', hdir2]);
      const hbOut = path.join(fixture, 'sync-heartbeat-out.json');
      const hbFd = fs.openSync(hbOut, 'w');
      spawn(process.execPath, [path.resolve(fileURLToPath(import.meta.url)), 'sync', '--store', lh2.A], { stdio: ['ignore', hbFd, hbFd] });
      fs.closeSync(hbFd);
      const sab1 = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(sab1), 0, 0, 6000);
      const lockAge = Date.now() - fs.statSync(path.join(lh2.A, '.capture.lock')).mtimeMs;
      let hbDone = false;
      for (let i = 0; i < 150 && !hbDone; i++) { if ((readOk(hbOut) ?? '').includes('"mode"')) hbDone = true; else Atomics.wait(new Int32Array(sab1), 0, 0, 200); } // ≤30s 硬帽，子进程事件不可靠（Atomics.wait 饥饿）改轮询产物文件
      ok(lockAge < 3000, 'sync r1: 持锁心跳续 mtime（6s 时锁龄 <3s，活锁不被 10s 陈旧阈值抢占）');
      ok(hbDone && (readOk(hbOut) ?? '').includes('"mode":"synced"') && !fs.existsSync(path.join(lh2.A, '.capture.lock')), 'sync r1: 慢 push 12s 持锁全程后 synced 且锁释放');
      // ---- R2 修复回归（终闸 C 册 finding 1：孤儿心跳→锁自愈净回归）----
      // 探活夹具须用独立 watcher 子进程：本进程 Atomics.wait 轮询期间事件循环不泵（victim 不被 reap 成永久
      // zombie，/proc 恒真，心跳测不出随父亡——实测 30s 满帽），真异步 watcher 才能收尸并观察锁龄破阈值。
      const lp2 = path.join(fixture, 'sync-orphan-lock');
      const watcherSrc = `import fs from 'node:fs';
import { spawn } from 'node:child_process';
const [lockPath, hbSrc, verdictPath] = process.argv.slice(2);
const victimSrc = \`const fs=require('node:fs');const {spawn}=require('node:child_process');
fs.writeFileSync(process.argv[1],'x');
spawn(process.execPath,['-e',process.argv[2],'--',process.argv[1],String(process.pid)],{detached:true,stdio:'ignore'}).on('error',()=>{}).unref();
setTimeout(()=>process.kill(process.pid,'SIGKILL'),300);\`;
const out = fs.openSync(verdictPath + '.log', 'a');
const victim = spawn(process.execPath, ['-e', victimSrc, '--', lockPath, hbSrc], { stdio: ['ignore', out, out] });
victim.on('exit', () => {});
fs.closeSync(out);
let okFlag = false;
const t0 = Date.now();
while (Date.now() - t0 < 30000) {
  await new Promise((r) => setTimeout(r, 200));
  try { if (Date.now() - fs.statSync(lockPath).mtimeMs > 10000) { okFlag = true; break; } } catch {}
}
fs.writeFileSync(verdictPath, okFlag ? 'PASS\\n' : 'FAIL\\n');
`;
      const watcherFile = path.join(fixture, 'sync-orphan-watcher.mjs');
      fs.writeFileSync(watcherFile, watcherSrc);
      const orphanVerdict = path.join(fixture, 'sync-orphan-verdict.txt');
      const wFd = fs.openSync(orphanVerdict + '.log', 'a');
      const watcher = spawn(process.execPath, [watcherFile, lp2, LOCK_HEARTBEAT_SRC, orphanVerdict], { stdio: ['ignore', wFd, wFd] });
      watcher.on('exit', () => {});
      fs.closeSync(wFd);
      const sab2 = new SharedArrayBuffer(4);
      let orphanOk = false;
      for (let i = 0; i < 175 && !orphanOk; i++) { // ≤35s 帽：watcher 裁决文件落 PASS ＝ 父 SIGKILL 后锁龄破 10s 陈旧阈值（心跳随父亡）
        if ((readOk(orphanVerdict) ?? '') === 'PASS\n') orphanOk = true;
        else Atomics.wait(new Int32Array(sab2), 0, 0, 200);
      }
      ok(orphanOk, 'sync r2: 父死 SIGKILL 后心跳随父亡（锁 10s 后恢复陈旧可抢占自愈，不孤儿）');
      if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
    }

    // id
    r = cmdId();
    ok(r.rc === 0 && ID_RE.test(r.out.trim()), 'id: 输出匹配 YYYYMMDD-HHMMSS-<4hex>');
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
  console.log(`selfcheck: ${pass} passed, ${fail} failed`);
  return { rc: fail === 0 ? 0 : 1, out: '' };
}

// ---- cards：被动审呈批卡（stdout-only；只读 experiences status/reuses 第 2 列/proposals sublime-*/events；
//      确定性＝输出无当前时刻维度＋各节固定排序；events 源＝$AE_EVENTS_PATH > <repo-root>/.skill-evolution/events.md，
//      repo-root 由本文件位置向上解析——防 eval 环境静默回退 live events）----
const CARDS_SECTIONS = {
  canary: '## canary 转全量（有使用注记的 canary 候选）',
  draft: '## draft 确认（reuses.md 第 2 列命中）',
  sublime: '## 升华提案（verdict: pending）',
  debt: '## 欠账（promoted ≥14 天无 outcome）',
  belief: '## 信念证据晋升（epistemic: belief 达 Evidence E3+）',
};
const EMPTY_MARK = '  （零命中——本节空）';
const tsToMs = (ts) => {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(ts ?? '');
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : NaN;
};

function resolveEventsPath() {
  if (process.env.AE_EVENTS_PATH) return process.env.AE_EVENTS_PATH;
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 32; i++) {
    const p = path.join(dir, '.skill-evolution', 'events.md');
    try { if (fs.statSync(p).isFile()) return p; } catch {}
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

function parseEvents(text) {
  // 七列：ts | event_id | skill | candidate | type | actor | pointer（行尾两空格注释不属于字段值）
  const rows = [];
  for (const raw of text.split('\n')) {
    if (!raw || raw.startsWith('#')) continue;
    const c = raw.split(' | ');
    if (c.length < 7) continue;
    rows.push({ ts: c[0], cand: c[3], type: c[4], actor: c[5], pointer: c.slice(6).join(' | ').replace(/\s{2}#.*$/, ''),
      canary: /  # canary$/.test(raw), canaryUse: /  # canary 使用/.test(raw) });
  }
  return rows;
}

function cmdCards(store, eventsPath) {
  if (eventsPath === null) process.stderr.write('cards: events 源未找到（AE_EVENTS_PATH 未设且向上无 .skill-evolution/events.md）\n');
  else if (readOk(eventsPath) === null) process.stderr.write(`cards: events 文件不可读：${eventsPath}\n`);
  const ev = parseEvents(readOk(eventsPath) ?? '');
  const byCand = new Map();
  for (const e of ev) {
    if (!byCand.has(e.cand)) byCand.set(e.cand, []);
    byCand.get(e.cand).push(e);
  }
  const now = Date.now();
  const canaryCards = [];
  const debtCards = [];
  for (const [cand, es] of byCand) {
    const promos = es.filter((e) => e.type === 'promoted');
    if (!promos.length) continue;
    const last = promos[promos.length - 1]; // append-only 文件：末条即最新
    if (last.actor === 'agent' && last.canary) {
      const notes = es.filter((e) => e.type === 'evidence_note' && e.canaryUse).length;
      if (notes >= 1) canaryCards.push({ id: cand, lines: [
        `- ${cand} | ${last.pointer}`,
        `  证据: events promoted（actor=agent  # canary）＋ canary 使用注记 ×${notes}`,
        '  建议: 人工核对注记后按 REVIEW-TEMPLATE「人工转全量」摘前缀',
      ] });
    }
    const outcomeAfter = es.some((e) => (e.type === 'outcome_verified' || e.type === 'outcome_failed') && e.ts > last.ts);
    const age = now - tsToMs(last.ts);
    if (!outcomeAfter && age >= 14 * 86400e3) debtCards.push({ ts: last.ts, lines: [
      `- ${cand} | promoted ${last.ts} 无 outcome_verified/outcome_failed`,
      `  证据: events promoted 行（actor=${last.actor}）`,
      '  建议: 补 outcome_verified/outcome_failed 事件或说明理由',
    ] });
  }
  canaryCards.sort((a, b) => a.id.localeCompare(b.id));
  debtCards.sort((a, b) => a.ts.localeCompare(b.ts)); // 旧者优先；至多 5 张（防卡牌洪水）
  const debtTop = debtCards.slice(0, 5);

  // draft 确认卡：呈批条件＝其 id 在 reuses.md 第 2 列出现（畸形行不参与，勘误走追加不改写）
  const reuseIds = new Map();
  for (const l of (readOk(path.join(store, 'reuses.md')) ?? '').split('\n')) {
    if (!l || l.startsWith('#')) continue;
    const col = l.split('|')[1];
    if (col === undefined) continue;
    const id = col.trim();
    if (id) reuseIds.set(id, (reuseIds.get(id) ?? 0) + 1);
  }
  const draftCards = [];
  for (const file of listExperiences(store)) {
    const { fm } = parseFile(readOk(file) ?? '');
    if (fm.get('status') !== 'draft') continue;
    if (fm.get('epistemic') === 'belief') continue; // #0025：信念不入 draft 确认卡（走信念证据晋升卡轨道）
    const id = fm.get('id');
    const n = reuseIds.get(id ?? '');
    if (!n) continue;
    draftCards.push({ id, lines: [
      `- ${id} | ${fm.get('summary') ?? ''}`,
      `  证据: reuses.md 第 2 列命中 ×${n}`,
      '  建议: 人工复核复用记录后 draft→confirmed',
    ] });
  }
  draftCards.sort((a, b) => a.id.localeCompare(b.id));

  // 升华提案卡：proposals/sublime-<YYYYMMDD>-<slug>.md 且 verdict: pending（每案一卡；目录缺失=空态不 crash）
  const propDir = path.join(store, 'proposals');
  let names = [];
  try { names = fs.readdirSync(propDir).filter((f) => /^sublime-.+\.md$/.test(f)).sort(); } catch {}
  const sublimeCards = names.flatMap((f) => {
    const text = readOk(path.join(propDir, f)) ?? '';
    if (!/^verdict: pending\s*$/m.test(text)) return [];
    const h1 = (text.split('\n').find((l) => /^# .+/.test(l)) ?? '').slice(2);
    return [{ lines: [
      `- proposals/${f} | ${h1 || '升华提案'}`,
      `  证据: proposals/${f}（verdict: pending）`,
      '  建议: 人工裁决 verdict（approved / rejected）',
    ] }];
  });


  // 信念证据晋升卡（#0025 第 5 类）：epistemic: belief 且 status: draft 且 body Evidence 行达 E3/E4（E3=跨项目复用一次，GROOMING Wave 2 E 分级；已转正信念不再重复出卡）
  const beliefCards = [];
  for (const file of listExperiences(store)) {
    const text = readOk(file) ?? '';
    const { fm } = parseFile(text);
    if (fm.get('epistemic') !== 'belief') continue;
    if (fm.get('status') !== 'draft') continue; // 已人工转正（draft→confirmed）的信念不再重复出晋升卡
    const evLine = text.split('\n').find((l) => /^Evidence: E[34]/.test(l));
    if (!evLine) continue;
    beliefCards.push({ id: fm.get('id') ?? '', lines: [
      `- ${fm.get('id') ?? ''} | ${fm.get('summary') ?? ''}`,
      `  证据: ${evLine.trim()}（E3+＝跨项目复用达成）`,
      '  建议: 人工核对复用证据后转正（draft→confirmed，信念生命周期）',
    ] });
  }
  beliefCards.sort((a, b) => a.id.localeCompare(b.id));
  const sec = (cards) => (cards.length ? cards.flatMap((c) => c.lines) : [EMPTY_MARK]);
  return { rc: 0, out: [
    '# CARDS — 被动审呈批卡',
    '> 只读源：experiences/*.md status＋reuses.md 第 2 列＋proposals/sublime-*＋events（AE_EVENTS_PATH > <repo-root>/.skill-evolution/events.md）；输出确定性，调用方重定向落盘',
    CARDS_SECTIONS.canary, ...sec(canaryCards), '', CARDS_SECTIONS.draft, ...sec(draftCards), '', CARDS_SECTIONS.sublime, ...sec(sublimeCards), '', CARDS_SECTIONS.debt, ...sec(debtTop), '', CARDS_SECTIONS.belief, ...sec(beliefCards),
  ].join('\n') + '\n' };
}

// ---- score：e-thresholds v0 确定性评分（#0026；stdout-only 只读——skill-uses 逐技能证据计数（note 前缀
//      helped/counter/considered-but-not-used）＋reuses 全域 context＋events 行数；无时钟/随机/env 维度，两跑逐字节一致）----
function parseSkillUses(store) {
  // 七列：date | skill | task | trigger | sections | anchors | note（畸形行不参与）
  const rows = [];
  for (const l of (readOk(path.join(store, 'skill-uses.md')) ?? '').split('\n')) {
    if (!l || l.startsWith('#')) continue;
    const c = l.split('|');
    if (c.length < 7 || !c[1].trim()) continue;
    rows.push({ skill: c[1].trim(), anchors: c[5].trim(), note: c.slice(6).join('|').trim() });
  }
  return rows;
}

function cmdScore(store, eventsPath) {
  const rows = parseSkillUses(store);
  const bySkill = new Map();
  for (const r of rows) {
    if (!bySkill.has(r.skill)) bySkill.set(r.skill, { helped: 0, counter: 0, opportunity: 0 });
    const s = bySkill.get(r.skill);
    s.opportunity++; // 机会分母 v0＝该技能 skill-uses 全部数据行（used＋considered 双录）
    if (/^helped/.test(r.note)) s.helped++;
    else if (/^counter/.test(r.note)) s.counter++;
  }
  const lines = ['# ae score — e-thresholds v0（counter≥2 回滚＞helped≥3 转正＞n=helped+counter<3 不动；机会分母＝该技能 skill-uses 全部数据行）'];
  if (!rows.length) lines.push('（零数据行——skill-uses.md 缺失或无有效行）');
  for (const [skill, s] of [...bySkill].sort((a, b) => a[0].localeCompare(b[0]))) {
    const verdict = s.counter >= 2 ? 'revert' : (s.helped >= 3 ? 'promote' : 'no-op');
    lines.push(`${skill} | helped=${s.helped} | counter=${s.counter} | opportunity=${s.opportunity} | verdict: ${verdict}`);
  }
  const rc = { helped: 0, 'not-helped': 0, counter: 0 };
  for (const l of (readOk(path.join(store, 'reuses.md')) ?? '').split('\n')) {
    if (!l || l.startsWith('#')) continue;
    const o = (l.split('|')[4] ?? '').trim();
    if (o in rc) rc[o]++;
  }
  lines.push(`reuses: helped=${rc.helped} not-helped=${rc['not-helped']} counter=${rc.counter}（store 全域 context，不计入上式）`);
  const evOk = eventsPath !== null && readOk(eventsPath) !== null ? eventsPath : null;
  lines.push(`events: ${evOk ? parseEvents(readOk(evOk)).length : 0} rows（${evOk ?? 'events 源未找到'}）`);
  return { rc: 0, out: lines.join('\n') + '\n' };
}

// ---- verify-anchors：skill-uses anchors 抽查（#0026；dotfiles-sha 走 git cat-file -e，foreign-repo sha 标
//      unverifiable-locally，plain path 存在即可解析；FNV-1a 确定性抽样；violation 即 rc1；stdout-only 只读）----
const fnv1a = (s) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
};

function cmdVerifyAnchors(store, rate) {
  const anchors = [];
  for (const r of parseSkillUses(store)) {
    for (let a of r.anchors.split(';')) { a = a.trim(); if (a) anchors.push(a); }
  }
  const lines = [];
  let checked = 0, violations = 0, skipped = 0;
  let inRepo = false;
  try { inRepo = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: store, stdio: ['ignore', 'ignore', 'ignore'] }).status === 0; } catch {}
  // store 非仓或 git 不可用 ⇒ sha 锚无从验证（SKIP unverifiable-locally），不得误报悬空
  for (const a of anchors) {
    if (rate < 1 && (fnv1a(a) % 10000) >= Math.round(rate * 10000)) continue; // FNV-1a 确定性抽样（两跑一致）
    checked++;
    if (a.startsWith('foreign:')) {
      skipped++;
      lines.push(`SKIP unverifiable-locally ${a}`);
      continue;
    }
    const m = /^(.*)@([0-9a-f]{40})$/.exec(a);
    if (m) {
      if (!inRepo) { skipped++; lines.push(`SKIP unverifiable-locally ${a}（store 非仓或 git 不可用）`); continue; }
      let r = null;
      try { r = spawnSync('git', ['cat-file', '-e', m[2]], { cwd: store, stdio: ['ignore', 'ignore', 'ignore'] }); } catch {}
      if (!r || r.error || r.status === null) { skipped++; lines.push(`SKIP unverifiable-locally ${a}（git 不可用或异常中断）`); }
      else if (r.status === 0) lines.push(`OK ${a}`);
      else { violations++; lines.push(`VIOLATION UNRESOLVABLE_SHA ${a}（悬空 sha）`); }
    } else {
      const p = path.isAbsolute(a) ? a : path.join(store, a);
      if (fs.existsSync(p)) lines.push(`OK ${a}`);
      else { violations++; lines.push(`VIOLATION UNRESOLVABLE_PATH ${a}（文件不存在）`); }
    }
  }
  lines.push(`verify-anchors: ${checked} checked, ${violations} violations, ${skipped} skipped（sample=${rate}）`);
  return { rc: violations ? 1 : 0, out: lines.join('\n') + '\n' };
}

// ---- knowledge：unified-memory 跨层只读面（sidecar Phase 3）——experiences 层复用 dedup 命中语义，
//      knowledge 层＝docs/agents/knowledge 的 modules/**/*.md＋knowledge-index.md；root 解析＝
//      $AE_KNOWLEDGE_PATH > 自 cwd 向上找 docs/agents/knowledge（project-compound 的 ./docs 相对语义）。
//      lint 只做机械可判定面（Tier 1 索引双向一致＋bootstrap 在场＋union merge 规则＋Tier 2 断链）；
//      唯一写动作＝Tier 1 union merge 规则 auto-fix（ensureUnionMergeRules，尾追加）；
//      Tier 2/3 语义判断（矛盾/过期/orphan）归 project-compound Lint 过程 ----
function resolveKnowledgePath() {
  if (process.env.AE_KNOWLEDGE_PATH) return process.env.AE_KNOWLEDGE_PATH;
  let dir = process.cwd();
  for (let i = 0; i < 32; i++) {
    const p = path.join(dir, 'docs', 'agents', 'knowledge');
    try { if (fs.statSync(p).isDirectory()) return p; } catch {}
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

// --scope 只读外仓解析：仓根（<p>/docs/agents/knowledge 为目录）→ 知识根；直指知识根（<p>/knowledge-index.md 在）→ <p>；否则 null
function resolveScopeRoot(p) {
  const d = path.join(p, 'docs', 'agents', 'knowledge');
  try { if (fs.statSync(d).isDirectory()) return d; } catch {}
  try { if (fs.statSync(path.join(p, 'knowledge-index.md')).isFile()) return p; } catch {}
  return null;
}

const listMdRecursive = (dir) => {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    if (e.isDirectory()) out.push(...listMdRecursive(path.join(dir, e.name)));
    else if (e.name.endsWith('.md')) out.push(path.join(dir, e.name));
  }
  return out;
};

const listKnowledgePages = (kroot) => [path.join(kroot, 'knowledge-index.md'), ...listMdRecursive(path.join(kroot, 'modules'))];

function cmdKnowledgeQuery(store, kroot, word) {
  // 多词（中文空格分隔）按词元 OR 命中、按命中词数降序——整串字面匹配对多词查询恒空（gt-d039）；
  // dedup 路径（storeMdHits 单 needle 字面语义）不动，查重保守超集契约保持。
  const terms = [...new Set(word.toLowerCase().split(/\s+/).filter(Boolean))];
  const knowledge = [];
  for (const file of (kroot === null ? [] : listKnowledgePages(kroot))) {
    const text = readOk(file);
    if (text === null) continue;
    const lower = text.toLowerCase();
    const score = terms.reduce((n, t) => n + (lower.includes(t) ? 1 : 0), 0);
    if (!score) continue;
    const h1 = text.split('\n').find((l) => /^# .+/.test(l));
    knowledge.push({ file, title: h1 ? h1.slice(2) : null, score });
  }
  knowledge.sort((a, b) => b.score - a.score);   // 稳定排序：同分保持原路径序
  for (const k of knowledge) delete k.score;
  // experiences 层单遍扫描：每文件解析一次、内存内计全部词元（R1-B：逐词元全库重扫 2000 词元实测 16.7s）；
  // 温层滤除与 hit 形状＝experienceHits/storeMdHits 同契约（selfcheck 有 supersede 不变式断言防漂移）
  const merged = new Map();
  for (const file of listExperiences(store)) {
    const text = readOk(file);
    if (text === null) continue;
    const { fm, title } = parseFile(text);
    if (fm.has('superseded_by') || fm.has('promoted_to')) continue;
    const lower = text.toLowerCase();
    const score = terms.reduce((n, t) => n + (lower.includes(t) ? 1 : 0), 0);
    if (!score) continue;
    merged.set(file, {
      hit: { file, title, type: fm.get('type') ?? null, tags: (fm.get('tags') ?? '').split(',').map((t) => t.trim()).filter(Boolean) },
      score,
    });
  }
  const experiences = [...merged.values()].sort((a, b) => b.score - a.score).map((e) => e.hit);   // 单遍文件名序＋稳定排序 ⇒ 跨词元同分＝文件名序（同 knowledge 层路径序）
  return { rc: 0, out: JSON.stringify({ experiences, knowledge, knowledge_root: kroot }) + '\n' };
}

// 索引表数据行第一列＝模块名（live 3 列与模板 4 列格式同构；表头/分隔行过滤：首列 模块/Module/主题 或路径位列 路径/摘要路径 即表头，全格仅破折号/空白即分隔行——形状识别，不锁单一表名）
const parseIndexNames = (text) => {
  const names = [];
  for (const l of (text ?? '').split('\n')) {
    const bullet = l.match(/^- \[([^\]]+)\]\(modules\/([^/#)\s]+)\.md(?:#[^)\s]*)?\)/);   // bullet 行（coding-gates 形态）：仅顶层 `- [文本](modules/x.md)`（可带 #锚）——对账键＝stem 非链接文本；其余形态不在支持面（漏认安全，目录扫描兜底）
    if (bullet) { names.push(bullet[2]); continue; }
    if (!l.startsWith('|')) continue;
    const cells = l.split('|').map((c) => c.trim());
    const name = (cells[1] ?? '').replace(/`/g, '');
    if (!name || name === '模块' || name === 'Module' || name === '主题' || /^-+$/.test(name)) continue;
    if (cells.every((c) => /^[-:\s]*$/.test(c))) continue;   // 分隔行：全格仅破折号/空白（含 :--- 对齐冒号）
    const pathCell = cells[cells.length - 1] || cells[cells.length - 2] || '';
    if (pathCell === '路径' || pathCell === '摘要路径') continue;   // 表头行：路径位列恰为表头字
    names.push(name);
  }
  return names;
};

// Tier 2 断链：模块页内相对 md 链接（围栏代码块跳过；http/mailto/#锚/绝对路径跳过；同目录/kroot/repo 根三候选解析）
const MD_LINK_RE = /\[[^\]]*\]\(([^)\s]+)(?:#[^)\s]*)?\)/g;
function scanBrokenLinks(kroot, pages) {
  let repoRoot = path.resolve(kroot, '..', '..', '..');   // 兜底：规范 <repo>/docs/agents/knowledge 布局
  for (let d = kroot; d !== path.dirname(d); d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) { repoRoot = d; break; }   // kroot 非标准布局（env 重定向等）时按 git 根定位
  }
  const findings = [];
  for (const file of pages) {
    let fenced = false;
    for (const l of (readOk(file) ?? '').split('\n')) {
      if (/^\s*```/.test(l)) { fenced = !fenced; continue; }
      if (fenced) continue;
      for (const m of l.matchAll(MD_LINK_RE)) {
        const t = m[1];
        if (/^(https?:|mailto:|#|\/)/.test(t)) continue;
        const okPath = [path.resolve(path.dirname(file), t), path.resolve(kroot, t), path.resolve(repoRoot, t)]
          .some((p) => fs.existsSync(p));
        if (!okPath) findings.push(`BROKEN_LINK ${path.relative(kroot, file)} → ${t}（Tier 2：修复或移除链接）`);
      }
    }
  }
  return findings;
}

// Tier 1 union merge 规则：log.md/feedback.md 为 append-only 日志——merge=union 免并行追加丢行；
// 行级 trim 等性判在场（位置无关，容忍 CRLF/行尾空白），缺失只在文件尾追加，永不改删既有行
const UNION_MERGE_RULES = ['docs/agents/knowledge/log.md merge=union', 'docs/agents/knowledge/feedback.md merge=union'];
const UNION_COMMIT_MSG = 'chore: add union merge driver for append-only knowledge files';

function ensureUnionMergeRules(knowledgeRoot) {
  // 规则 pattern 为 repo 根相对：repoRoot＝自 knowledgeRoot 上行首个含 .git 的目录（同 scanBrokenLinks 探测语义）；
  // 上行到底仍无 .git → 保守跳过（零写入，裁定 B）
  let repoRoot = null;
  for (let d = knowledgeRoot; d !== path.dirname(d); d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) { repoRoot = d; break; }
  }
  if (repoRoot === null) return { appended: [], skipped: true };
  const ga = path.join(repoRoot, '.gitattributes');
  let existing = '';
  try { existing = fs.readFileSync(ga).toString('latin1'); } catch {} // latin1 字节保真：非 UTF-8 既有内容读写零损耗（B 册终闸）
  const present = new Set(existing.split('\n').map((l) => l.trim()));
  let out = existing;
  const appended = [];
  for (const rule of UNION_MERGE_RULES) {
    if (present.has(rule)) continue;
    if (out !== '' && !out.endsWith('\n')) out += '\n'; // 既有内容无尾换行先补一（永不粘行）
    out += `${rule}\n`;
    appended.push(rule);
  }
  if (appended.length) {
    try { fs.writeFileSync(ga, Buffer.from(out, 'latin1')); } catch (e) {
      // 写失败降级不崩：rc 语义不变（union 不入 findings），stderr 告警不污染 stdout 契约（B 册终闸）
      process.stderr.write(`union merge rule: 追加失败（${ga} 只读或非常规文件？）: ${e.message}\n`);
      return { appended: [] };
    }
    // 范围 A：追加成功即自动 commit，规则才能随版本库分发到其他 clone；仅此 pathspec、绝不 push。
    // commit 失败（非真仓/无 identity/只读/rebase 中途）降级＝stderr 一行警告，appended 照实、lint rc 不变。
    // ident 探针（git var）与 commit 同源判定：无 identity（CI 常态）在 add 前拦截，免 add 成功后 commit 失败留 .gitattributes 滞留用户暂存区；
    // timeout 墙：用户仓 pre-commit 钩子（husky 等）挂起不得拖死 knowledge lint，超时即降级警告。
    // 新建 .gitattributes 未跟踪时 partial-commit pathspec 只认已跟踪文件 → 先 add 此路径再 commit（同款仅此 pathspec）
    let gc = spawnSync('git', ['-C', repoRoot, 'var', 'GIT_COMMITTER_IDENT'], { encoding: 'utf8', timeout: 30000 });
    if (!gc.error && gc.status === 0) {
      gc = spawnSync('git', ['-C', repoRoot, 'add', '--', '.gitattributes'], { encoding: 'utf8', timeout: 30000 });
    }
    if (!gc.error && gc.status === 0) {
      gc = spawnSync('git', ['-C', repoRoot, 'commit', '-m', UNION_COMMIT_MSG, '--', '.gitattributes'], { encoding: 'utf8', timeout: 30000 });
    }
    if (gc.error || gc.status !== 0) {
      const reason = gc.error ? gc.error.message : ((gc.stderr || '').split('\n').find(Boolean) ?? `exit=${gc.status ?? '?'} signal=${gc.signal ?? '-'}`);
      process.stderr.write(`union merge rule: 自动 commit 失败（${reason}）\n`);
    }
  }
  return { appended };
}

function cmdKnowledgeLint(kroot, fix = false) {   // 默认只读（不写不修，文档契约＝unified-memory SKILL.md「Lint 分工」）；fix=--fix 显式启用 union auto-fix
  const findings = [];
  const indexText = readOk(path.join(kroot, 'knowledge-index.md'));
  if (indexText === null) findings.push('BOOTSTRAP_MISSING knowledge-index.md（Layer 1 目录缺失——见 project-compound SKILL.md Bootstrap）');
  if (readOk(path.join(kroot, 'log.md')) === null) findings.push('BOOTSTRAP_MISSING log.md（append-only 日志缺失——Bootstrap 种子 `# Knowledge Log`）');
  const pages = listMdRecursive(path.join(kroot, 'modules'));
  if (indexText !== null) {
    const names = parseIndexNames(indexText);
    const stems = pages.map((p) => path.basename(p).replace(/\.md$/, ''));
    for (const s of stems) if (!names.includes(s)) findings.push(`INDEX_GAP modules/${s}.md 未列入 knowledge-index（Tier 1：补行 (no summary) 占位）`);
    for (const n of names) if (!stems.includes(n)) findings.push(`DEAD_INDEX_ENTRY 索引行 ${n} 无对应 modules/${n}.md（Tier 1：Description 前缀 [MISSING]，永不删行）`);
  }
  findings.push(...scanBrokenLinks(kroot, pages));
  for (const p of pages) {   // 借鉴 Source pin：页级 **Source:** 行（行首可带 '> '）出现才校验，无行不检查；围栏内示例行跳过（终闸 B 册，镜像 scanBrokenLinks）；hex=上游文件 sha256 前 12 位或上游 git short-sha
    let fenced = false;
    const src = [];
    for (const l of (readOk(p) ?? '').split('\n')) {
      if (/^\s*```/.test(l)) { fenced = !fenced; continue; }
      if (fenced) continue;
      if (/^(?:> )?\*\*Source:\*\*/.test(l)) src.push(l);
    }
    if (src.length && !src.every((l) => /^(?:> )?\*\*Source:\*\* \S.* @ [0-9a-f]{7,40}$/.test(l)))
      findings.push(`BORROW_SOURCE_FMT modules/${path.basename(p)} Source 行格式非法（**Source:** <上游路径> @ <hex 7-40 位>；hex=上游文件 sha256 前 12 位或上游 git short-sha）`);
  }
  const union = fix ? ensureUnionMergeRules(kroot) : { appended: [], skipped: true, read_only: true }; // 默认只读零写入；--fix 才 auto-fix（不增 findings，rc 语义不变；无 git 根＝保守跳过）
  const unionLine = union.skipped ? (union.read_only ? 'union merge rule: skipped (read-only)' : 'union merge rule: skipped (no git root)')
    : union.appended.length
      ? `union merge rule: appended(${union.appended.map((l) => path.basename(l.split(' ')[0])).join(', ')})`
      : 'union merge rule: ok';
  const unionScope = fix ? 'union merge 规则 auto-fix' : 'union merge 规则（--fix 显式修复）';   // 脚注如实反映本次未落 auto-fix（lifecycle.mjs 仅认「knowledge lint:」末行前缀，不受影响）
  const out = [...findings, unionLine, `knowledge lint: ${findings.length} findings（机械面：Tier 1 索引双向＋bootstrap＋${unionScope}＋Tier 2 断链；Tier 2/3 语义判断层归 project-compound Lint 过程）`].join('\n') + '\n';
  return { rc: findings.length ? 1 : 0, out };
}

// ---- dispatch ----
function usage() {
  return [
    'usage: ae.mjs [--store <dir>] <command> [args]',
    '  id                       生成 YYYYMMDD-HHMMSS-<4hex>',
    '  capture                  无参铸 ID（同 id）',
    '  capture --from <draft.md>  草稿落盘：id 缺省铸+回填→validate 过闸→写 experiences/<id>.md→INDEX 追加行；frontmatter 链型 related:/supersedes:/conflicts-with:（对立结论链，勿静默并行入库）',
    '  dedup "<词>"             全文大小写不敏感查重（保守超集），输出 {hits:[...]}，只报命中不裁决',
    '  dedup "<词>" --scope=verifier  盲视作用域：仅命中 <store>/practice/ 前缀（轮次台账等执行证据），经验正文/知识层/派生聚合一律不可见',
    '  supersede <id> --by <新经验id>  温层退役标记：superseded_by（查询默认滤除，不删除）',
    '  promote <id> --to <语义页引用>  升华闭环标记：promoted_to（查询默认滤除，不删除）',
    '  validate <file>          frontmatter 契约检查，逐发现输出 {code,subject,evidence,supportedFixes}（干净 rc0）',
    '  index --check            重生成 INDEX.md 与盘上 diff（一致 rc0／漂移 rc1 并打印漂移行）',
    '  sync [store]             store 与远端机械收敛：pull --rebase＋机械冲突策略＋push（capture 落盘后自动调用同一逻辑），verdict JSON → stdout',
    '  cards                    被动审呈批卡（stdout-only 只读；events = AE_EVENTS_PATH > <repo-root>/.skill-evolution/events.md）',
    '  score                    e-thresholds v0 确定性评分（stdout-only 只读；per-skill helped/counter/机会分母＋reuses 全域＋events 行数；两跑逐字节一致）',
    '  verify-anchors [--sample <0..1>]  skill-uses anchors 抽查（dotfiles-sha＝git cat-file -e；foreign 标 unverifiable-locally；violation 即 rc1）',
    '  knowledge query "<词>"   跨层检索：experiences（store）＋docs/agents/knowledge（modules/*.md＋knowledge-index.md），输出 {experiences,knowledge,knowledge_root}；--scope <外仓> 只读查外仓（仓根或直指知识根）',
    '  knowledge lint           知识库机械检查（Tier 1 索引双向＋bootstrap＋Tier 2 断链；默认只读不写不修，--fix 显式启用 union merge 规则修复；root＝AE_KNOWLEDGE_PATH > 自 cwd 向上 docs/agents/knowledge；--scope 只读同 query）',
    '  selfcheck                临时夹具 store 自检（含 legacy 无 summary 行）',
    `  默认 store: ${resolveDefaultStore()}（--store 覆盖；评测一律显式传 --store）`,
    '',
  ].join('\n');
}

function main(argv) {
  const args = [...argv];
  let store;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--store') { store = args[i + 1]; args.splice(i, 2); i--; }
    else if (args[i]?.startsWith('--store=')) { store = args[i].slice(8); args.splice(i, 1); i--; }
  }
  if (store === undefined) store = resolveDefaultStore();
  const [cmd, ...rest] = args;
  switch (cmd) {
    case 'id': return cmdId();
    case 'capture': {
      if (rest.length === 0) return cmdId();
      const allowed = new Set(['--from', '--force-new']);
      const bad = rest.filter((a) => a?.startsWith('--') && !allowed.has(a));
      if (bad.length) return { rc: 2, out: `capture: 未知旗标: ${bad[0]}\n` + usage() };
      const forceNew = rest.includes('--force-new');
      const i = rest.indexOf('--from');
      const draft = i !== -1 ? rest[i + 1] : undefined;
      if (i !== -1 && draft && !draft.startsWith('--')) return cmdCapture(store, draft, forceNew);
      return { rc: 2, out: 'capture: 用法 capture（无参铸 ID）| capture --from <draft.md> [--force-new]\n' + usage() };
    }
    case 'dedup': {
      if (rest.some((a) => a?.startsWith('--') && a !== '--scope=verifier')) return { rc: 2, out: 'dedup: 仅支持 --scope=verifier\n' + usage() };   // [ocr-5] 未知 --token 拒绝 rc2（不再误作关键词）
      const word = rest.find((a) => !a?.startsWith('--'));
      return cmdDedup(store, word, rest.includes('--scope=verifier') ? 'verifier' : undefined);
    }
    case 'supersede': {
      const by = rest.includes('--by') ? rest[rest.indexOf('--by') + 1] : null;
      if (!rest[0] || rest[0].startsWith('--') || !by) return { rc: 2, out: 'supersede: 用法 supersede <id> --by <新经验id>\n' + usage() };
      return cmdMark(store, rest[0], 'superseded_by', by);
    }
    case 'promote': {
      const to = rest.includes('--to') ? rest[rest.indexOf('--to') + 1] : null;
      if (!rest[0] || rest[0].startsWith('--') || !to) return { rc: 2, out: 'promote: 用法 promote <id> --to <语义页引用>\n' + usage() };
      return cmdMark(store, rest[0], 'promoted_to', to);
    }
    case 'validate':
      if (!rest[0]) return { rc: 2, out: 'validate: 缺文件参数\n' + usage() };
      return cmdValidate(rest[0]);
    case 'index':
      if (rest[0] !== '--check') return { rc: 2, out: 'index: 仅支持 index --check\n' + usage() };
      return cmdIndexCheck(store);
    case 'sync':
      if (rest.length > 1 || (rest[0]?.startsWith('--'))) return { rc: 2, out: 'sync: 用法 sync [store]（缺省用 --store 或默认 store）\n' + usage() };
      return cmdSync(rest[0] ?? store);
    case 'cards': return cmdCards(store, resolveEventsPath());
    case 'score': return cmdScore(store, resolveEventsPath());
    case 'verify-anchors': {
      let rate = 1;
      const i = rest.indexOf('--sample');
      if (i !== -1) {
        const v = Number(rest[i + 1]);
        if (!Number.isFinite(v) || v < 0 || v > 1) return { rc: 2, out: 'verify-anchors: --sample 须为 0..1 的小数\n' + usage() };
        rate = v;
      }
      return cmdVerifyAnchors(store, rate);
    }
    case 'selfcheck': return cmdSelfcheck();
    case 'knowledge': {
      const [ksub, ...kargs] = rest;
      if (ksub !== 'query' && ksub !== 'lint') return { rc: 2, out: usage() };
      const si = kargs.indexOf('--scope');
      const se = kargs.findIndex((a) => a?.startsWith('--scope='));   // 等号形式与 --store=/dedup --scope= 家族惯例对齐（终闸 B 册 W1：等号形式静默忽略=查错根）
      if (kargs.filter((a) => a === '--scope' || a?.startsWith('--scope=')).length > 1)
        return { rc: 2, out: `knowledge ${ksub}: 重复 --scope 旗标\n` + usage() };   // 防静默错解析（终闸 B 册）
      const scope = si !== -1 ? kargs[si + 1] : se !== -1 ? kargs[se].slice(8) : undefined;
      if ((si !== -1 || se !== -1) && (scope === undefined || scope === '' || scope.startsWith('--')))
        return { rc: 2, out: `knowledge ${ksub}: --scope 需路径参数\n` + usage() };   // 照 capture 旗标模式：无值 rc2
      let kroot = resolveKnowledgePath();
      if (scope !== undefined) {
        kroot = resolveScopeRoot(scope);
        if (kroot === null) return { rc: 1, out: `knowledge ${ksub}: --scope 无效: ${scope}（无 docs/agents/knowledge 且无 knowledge-index.md）\n` };
      }
      if (ksub === 'query') {
        const word = kargs.find((a, i) => !a.startsWith('--') && (si === -1 || i !== si + 1));   // si=-1 时不得误排首位关键词（ocr R1 critical：si+1=0 恒排 index0）
        if (!word) return { rc: 2, out: 'knowledge query: 缺关键词参数\n' + usage() };
        return cmdKnowledgeQuery(store, kroot, word);
      }
      const fixBad = kargs.find((a) => a?.startsWith('--fix') && a !== '--fix');
      if (fixBad) return { rc: 2, out: `knowledge lint: 未知旗标: ${fixBad}\n` + usage() };   // 防静默错解析：--fix=true 等号形式不识别即 rc2（终闸 B 册 W1 同类）
      if (kroot === null) return { rc: 1, out: 'knowledge lint: 未找到 docs/agents/knowledge（自 cwd 向上解析；AE_KNOWLEDGE_PATH 可覆盖）\n' };
      const fix = kargs.includes('--fix');   // --fix 显式 opt-in 修复（默认只读）
      return cmdKnowledgeLint(kroot, scope !== undefined ? false : fix);   // --scope 只读优先：与 --fix 同给时 --fix 忽略（外仓契约不容击穿，终闸 C 册）
    }
    default: return { rc: 2, out: usage() };
  }
}

const r = main(process.argv.slice(2));
if (r.out) process.stdout.write(r.out);
if (r.err) process.stderr.write(r.err);
process.exitCode = r.rc;
