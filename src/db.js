'use strict';

const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const nodePath = require('node:path');

/** 值转 SQL 字面量 */
function sqlLiteral(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return "X'" + Buffer.from(v).toString('hex') + "'";
  return "'" + String(v).replace(/'/g, "''") + "'";
}

/** 值转 JSON 可序列化形式 */
function jsonValue(v) {
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Uint8Array) return '0x' + Buffer.from(v).toString('hex');
  return v === undefined ? null : v;
}

function previewValue(v) {
  if (v === null || v === undefined) return 'NULL';
  if (v instanceof Uint8Array) return `<BLOB ${v.byteLength}B>`;
  const s = String(v);
  return s.length > 24 ? s.slice(0, 24) + '…' : s;
}

/** 给标识符加双引号并转义 */
function q(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

/** 去掉注释后判断语句类型 */
function classify(sql) {
  const s = String(sql)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .trim();
  const kw = (s.match(/^[a-zA-Z]+/) || [''])[0].toUpperCase();
  return {
    kw,
    isQuery: ['SELECT', 'WITH', 'PRAGMA', 'EXPLAIN', 'VALUES', 'TABLE'].includes(kw),
  };
}

/** 把 SQLite 返回值转成可跨进程传递的纯数据 */
function normalize(value) {
  if (typeof value === 'bigint') {
    return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  }
  if (value instanceof Uint8Array) {
    return { __blob: true, size: value.byteLength };
  }
  return value;
}

function normalizeRow(row) {
  const out = {};
  for (const key of Object.keys(row)) out[key] = normalize(row[key]);
  return out;
}

/**
 * 按分号切分多条语句，自动跳过字符串、注释以及 CREATE TRIGGER 的 BEGIN…END 块
 */
function splitStatements(sql) {
  const src = String(sql);
  const out = [];
  let cur = '';
  let depth = 0;
  let state = 'normal';
  let i = 0;

  const isTrigger = () => /^\s*CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(cur);

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (state === 'normal') {
      if (ch === "'") { state = 'single'; cur += ch; i++; continue; }
      if (ch === '"') { state = 'double'; cur += ch; i++; continue; }
      if (ch === '`') { state = 'backtick'; cur += ch; i++; continue; }
      if (ch === '[') { state = 'bracket'; cur += ch; i++; continue; }
      if (ch === '-' && next === '-') { state = 'line'; cur += ch; i++; continue; }
      if (ch === '/' && next === '*') { state = 'block'; cur += '/*'; i += 2; continue; }
      if (ch === ';' && depth === 0) {
        if (cur.trim()) out.push(cur.trim());
        cur = '';
        i++;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        let j = i;
        while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++;
        const word = src.slice(i, j).toUpperCase();
        const triggerStmt = isTrigger();
        if (word === 'CASE') depth++;
        else if (word === 'BEGIN' && triggerStmt) depth++;
        else if (word === 'END' && depth > 0) depth--;
        cur += src.slice(i, j);
        i = j;
        continue;
      }
      cur += ch;
      i++;
      continue;
    }

    cur += ch;
    i++;
    if (state === 'single' && ch === "'") {
      if (next === "'") { cur += next; i++; } else state = 'normal';
    } else if (state === 'double' && ch === '"') {
      if (next === '"') { cur += next; i++; } else state = 'normal';
    } else if (state === 'backtick' && ch === '`') {
      state = 'normal';
    } else if (state === 'bracket' && ch === ']') {
      state = 'normal';
    } else if (state === 'line' && (ch === '\n' || ch === '\r')) {
      state = 'normal';
    } else if (state === 'block' && ch === '*' && next === '/') {
      cur += next;
      i++;
      state = 'normal';
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/* ============ 结构修改：CREATE TABLE 解析 ============ */

const COL_CLAUSE_WORDS = new Set([
  'CONSTRAINT', 'PRIMARY', 'NOT', 'NULL', 'UNIQUE', 'CHECK',
  'DEFAULT', 'COLLATE', 'REFERENCES', 'GENERATED', 'AS',
]);

/** 把字符串 / 引号标识符内部替换为空格（长度不变），便于按关键字扫描 */
function maskLiterals(sql) {
  const chars = String(sql).split('');
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      chars[i] = ' ';
      while (j < chars.length) {
        if (chars[j] === ch) {
          chars[j] = ' ';
          if (chars[j + 1] === ch) {
            chars[j + 1] = ' ';
            j += 2;
            continue;
          }
          break;
        }
        chars[j] = ' ';
        j++;
      }
      i = j + 1;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      chars[i] = ' ';
      while (j < chars.length && chars[j] !== ']') {
        chars[j] = ' ';
        j++;
      }
      if (j < chars.length) chars[j] = ' ';
      i = j + 1;
      continue;
    }
    i++;
  }
  return chars.join('');
}

/** 找到与 openIdx 处 '(' 匹配的 ')' */
function matchParen(sql, openIdx) {
  let depth = 0;
  let i = openIdx;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      i++;
      continue;
    }
    if (ch === '[') {
      i++;
      while (i < sql.length && sql[i] !== ']') i++;
      i++;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  throw new Error('建表语句括号不匹配');
}

/** 按顶层逗号切分字段定义 */
function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let cur = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '-' && next === '-') {
      const nl = text.indexOf('\n', i);
      const end = nl < 0 ? text.length : nl;
      cur += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && next === '*') {
      const e = text.indexOf('*/', i + 2);
      const end = e < 0 ? text.length : e + 2;
      cur += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === ch) {
          if (text[j + 1] === ch) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      cur += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      while (j < text.length && text[j] !== ']') j++;
      cur += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

/** 读取标识符（"x" / `x` / [x] / 裸名） */
function readIdent(text, start) {
  let i = start;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (i >= text.length) return { value: '', end: i, quoted: false };
  const ch = text[i];
  if (ch === '"' || ch === '`' || ch === "'") {
    const quote = ch;
    let value = '';
    let j = i + 1;
    while (j < text.length) {
      if (text[j] === quote) {
        if (text[j + 1] === quote) {
          value += quote;
          j += 2;
          continue;
        }
        break;
      }
      value += text[j];
      j++;
    }
    return { value, end: j + 1, quoted: true };
  }
  if (ch === '[') {
    const close = text.indexOf(']', i + 1);
    return {
      value: text.slice(i + 1, close < 0 ? text.length : close),
      end: close < 0 ? text.length : close + 1,
      quoted: true,
    };
  }
  let j = i;
  while (j < text.length && !/[\s(),]/.test(text[j])) j++;
  return { value: text.slice(i, j), end: j, quoted: false };
}

/** 拆开单个字段定义：名称 / 类型 / 约束 */
function splitColumnDef(seg) {
  const nameInfo = readIdent(seg, 0);
  if (!nameInfo.value) throw new Error('字段定义无法解析：' + seg.trim());
  const rest = seg.slice(nameInfo.end);
  const masked = maskLiterals(rest);
  let depth = 0;
  let cut = -1;
  let i = 0;
  while (i < masked.length) {
    const ch = masked[i];
    if (ch === '(') {
      depth++;
      i++;
      continue;
    }
    if (ch === ')') {
      depth--;
      i++;
      continue;
    }
    if (depth === 0 && /[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < masked.length && /[A-Za-z0-9_$]/.test(masked[j])) j++;
      if (COL_CLAUSE_WORDS.has(masked.slice(i, j).toUpperCase())) {
        cut = i;
        break;
      }
      i = j;
      continue;
    }
    i++;
  }
  return {
    name: nameInfo.value,
    type: cut < 0 ? rest.trim() : rest.slice(0, cut).trim(),
    constraints: cut < 0 ? '' : rest.slice(cut).trim(),
  };
}

/** 把约束文本拆成 token，括号组与引号内容各算一个 token */
function tokenizeSql(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '-' && text[i + 1] === '-') {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2);
      i = e < 0 ? text.length : e + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === ch) {
          if (text[j + 1] === ch) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      tokens.push({ kind: 'quoted', text: text.slice(i, j + 1), start: i, end: j + 1 });
      i = j + 1;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      while (j < text.length && text[j] !== ']') j++;
      tokens.push({ kind: 'quoted', text: text.slice(i, j + 1), start: i, end: j + 1 });
      i = j + 1;
      continue;
    }
    if (ch === '(') {
      const close = matchParen(text, i);
      tokens.push({ kind: 'paren', text: text.slice(i, close + 1), start: i, end: close + 1 });
      i = close + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < text.length && /[A-Za-z0-9_$]/.test(text[j])) j++;
      tokens.push({ kind: 'word', text: text.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < text.length && /[0-9a-fA-FxX._]/.test(text[j])) j++;
      tokens.push({ kind: 'number', text: text.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }
    tokens.push({ kind: 'punct', text: ch, start: i, end: i + 1 });
    i++;
  }
  return tokens;
}

/** 解析单个字段的约束列表（NOT NULL / DEFAULT / PRIMARY KEY…） */
function parseColumnClauses(text) {
  const tokens = tokenizeSql(text);
  const clauses = [];
  const wordAt = (k) => (tokens[k] && tokens[k].kind === 'word' ? tokens[k].text.toUpperCase() : '');

  const parseOne = (k) => {
    if (k >= tokens.length) return null;
    const t = tokens[k];
    let n = k + 1;
    let end = t.end;
    const w = t.kind === 'word' ? t.text.toUpperCase() : '';
    const take = () => {
      if (n < tokens.length) {
        end = tokens[n].end;
        n++;
      }
    };
    const takeOnConflict = () => {
      if (wordAt(n) === 'ON' && wordAt(n + 1) === 'CONFLICT' && tokens[n + 2]) {
        take();
        take();
        take();
      }
    };

    switch (w) {
      case 'PRIMARY': {
        take();
        let guard = 0;
        while (n < tokens.length && guard++ < 8) {
          const w2 = wordAt(n);
          if (w2 === 'ASC' || w2 === 'DESC' || w2 === 'AUTOINCREMENT') {
            take();
            continue;
          }
          if (w2 === 'ON' && wordAt(n + 1) === 'CONFLICT') {
            take();
            take();
            if (n < tokens.length) take();
            continue;
          }
          break;
        }
        return { kind: 'primary', end, next: n };
      }
      case 'NOT':
        take();
        takeOnConflict();
        return { kind: 'notnull', end, next: n };
      case 'NULL':
        return { kind: 'null', end, next: n };
      case 'UNIQUE':
        takeOnConflict();
        return { kind: 'unique', end, next: n };
      case 'CHECK':
        take();
        return { kind: 'check', end, next: n };
      case 'DEFAULT': {
        if (tokens[n] && tokens[n].kind === 'punct' && (tokens[n].text === '-' || tokens[n].text === '+')) take();
        take();
        return { kind: 'default', end, next: n };
      }
      case 'COLLATE':
        take();
        return { kind: 'collate', end, next: n };
      case 'REFERENCES': {
        take();
        if (tokens[n] && tokens[n].kind === 'paren') take();
        let guard = 0;
        while (n < tokens.length && guard++ < 12) {
          const w2 = wordAt(n);
          if (w2 === 'ON' && (wordAt(n + 1) === 'DELETE' || wordAt(n + 1) === 'UPDATE')) {
            take();
            take();
            take();
            if (wordAt(n - 1) === 'SET') take();
            continue;
          }
          if (w2 === 'MATCH') {
            take();
            take();
            continue;
          }
          if (w2 === 'NOT' && wordAt(n + 1) === 'DEFERRABLE') {
            take();
            take();
            continue;
          }
          if (w2 === 'DEFERRABLE') {
            take();
            if (wordAt(n) === 'INITIALLY') {
              take();
              take();
            }
            continue;
          }
          if (w2 === 'INITIALLY') {
            take();
            take();
            continue;
          }
          break;
        }
        return { kind: 'references', end, next: n };
      }
      case 'GENERATED': {
        take();
        take();
        take();
        if (wordAt(n) === 'STORED' || wordAt(n) === 'VIRTUAL') take();
        return { kind: 'generated', end, next: n };
      }
      case 'AS': {
        take();
        if (wordAt(n) === 'STORED' || wordAt(n) === 'VIRTUAL') take();
        return { kind: 'generated', end, next: n };
      }
      default:
        return { kind: 'other', end: t.end, next: k + 1 };
    }
  };

  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (wordAt(i) === 'CONSTRAINT') {
      const sub = parseOne(i + 2);
      if (sub) {
        clauses.push({
          kind: sub.kind,
          start: t.start,
          end: sub.end,
          text: text.slice(t.start, sub.end),
        });
        i = sub.next;
      } else {
        const nameTok = tokens[i + 1];
        const end = nameTok ? nameTok.end : t.end;
        clauses.push({ kind: 'other', start: t.start, end, text: text.slice(t.start, end) });
        i += 2;
      }
      continue;
    }
    const sub = parseOne(i);
    clauses.push({ kind: sub.kind, start: t.start, end: sub.end, text: text.slice(t.start, sub.end) });
    i = sub.next;
  }
  return clauses;
}

/** 去掉旧的 NOT NULL / DEFAULT 子句，再按需追加新值 */
function rebuildColumnConstraints(constraints, { notNull, defaultValue }) {
  const kept = parseColumnClauses(constraints || '')
    .filter((c) => c.kind !== 'notnull' && c.kind !== 'default')
    .map((c) => c.text.trim())
    .filter(Boolean);
  if (notNull) kept.push('NOT NULL');
  const def = String(defaultValue || '').trim();
  if (def) kept.push('DEFAULT ' + def);
  return kept.join(' ');
}

/** 解析 CREATE TABLE 语句：括号内的字段定义与尾部选项 */
function parseCreateTable(sql) {
  const text = String(sql || '');
  const masked = maskLiterals(text);
  if (/^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(masked)) throw new Error('虚拟表不支持修改字段');
  const m = /^\s*CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TABLE\s+/i.exec(masked);
  if (!m) throw new Error('无法解析建表语句');
  let idx = m[0].length;
  const ifNot = /^IF\s+NOT\s+EXISTS\s+/i.exec(masked.slice(idx));
  if (ifNot) idx += ifNot[0].length;

  const first = readIdent(text, idx);
  idx = first.end;
  if (idx < text.length && text[idx] === '.') {
    idx = readIdent(text, idx + 1).end;
  }
  const open = text.indexOf('(', idx);
  if (open < 0) throw new Error('无法解析建表语句（缺少字段定义）');
  if (masked.slice(idx, open).trim()) throw new Error('无法解析建表语句');
  const close = matchParen(text, open);
  return {
    body: text.slice(open + 1, close),
    tail: text.slice(close + 1).trim(),
  };
}

/** 用新的字段定义拼回 CREATE TABLE 语句 */
function buildCreateTableSql(tableName, segments, tail) {
  const body = segments.map((s) => '  ' + s.trim()).join(',\n');
  return `CREATE TABLE ${q(tableName)} (\n${body}\n)${tail ? ' ' + tail : ''}`;
}

class DbManager {
  constructor() {
    this.db = null;
    this.file = null;
    this.metaCache = new Map();
    this.history = [];
    this.histSeq = 0;
    this.historyDir = nodePath.join(os.tmpdir(), 'sqlite-glass-history');
  }

  get isOpen() {
    return !!this.db;
  }

  requireOpen() {
    if (!this.db) throw new Error('尚未打开数据库文件');
    return this.db;
  }

  open(file, keepHistory = false) {
    if (!file) throw new Error('无效的文件路径');
    if (!keepHistory) this.clearHistory();
    this.close(false);
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA foreign_keys = ON');
    } catch (_) {
      /* 忽略 PRAGMA 失败 */
    }
    this.db = db;
    this.file = file;
    this.metaCache.clear();
    this.invalidate();
    return { file, fileName: file.split(/[\\/]/).pop() };
  }

  create(file) {
    if (fs.existsSync(file) && fs.statSync(file).size > 0) {
      return this.open(file);
    }
    return this.open(file);
  }

  close(clearHistory = true) {
    if (this.db) {
      try {
        this.db.close();
      } catch (_) {
        /* 忽略关闭异常 */
      }
    }
    this.db = null;
    this.file = null;
    this.metaCache.clear();
    this.invalidate();
    if (clearHistory) this.clearHistory();
  }

  /* ============ 操作记录 / 回滚 ============ */
  record(entry) {
    const item = { id: ++this.histSeq, time: Date.now(), ...entry };
    this.history.unshift(item);
    while (this.history.length > 100) {
      const old = this.history.pop();
      if (old.snapshot) {
        try {
          fs.unlinkSync(old.snapshot);
        } catch (_) {
          /* 忽略 */
        }
      }
    }
    return item;
  }

  historyList() {
    return this.history.map((h) => ({
      id: h.id,
      time: h.time,
      kind: h.kind,
      title: h.title,
      detail: h.detail || '',
      undoable: !!h.undo,
    }));
  }

  clearHistory() {
    for (const h of this.history) {
      if (h.snapshot) {
        try {
          fs.unlinkSync(h.snapshot);
        } catch (_) {
          /* 忽略 */
        }
      }
    }
    this.history = [];
  }

  /** 为需要整体还原的操作生成数据库快照 */
  snapshot() {
    const db = this.requireOpen();
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (_) {
      /* 非 WAL 模式可忽略 */
    }
    fs.mkdirSync(this.historyDir, { recursive: true });
    const file = nodePath.join(
      this.historyDir,
      `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`
    );
    fs.copyFileSync(this.file, file);
    return file;
  }

  restoreSnapshot(file) {
    const target = this.file;
    if (!target) throw new Error('数据库未打开');
    if (this.db) {
      try {
        this.db.close();
      } catch (_) {
        /* 忽略 */
      }
    }
    this.db = null;
    for (const suffix of ['-wal', '-shm']) {
      try {
        fs.rmSync(target + suffix, { force: true });
      } catch (_) {
        /* 忽略 */
      }
    }
    fs.copyFileSync(file, target);
    this.open(target, true);
  }

  /** 回滚指定记录（连同其后的所有操作） */
  undo(id) {
    const idx = this.history.findIndex((h) => h.id === id);
    if (idx < 0) throw new Error('操作记录不存在或已失效');
    const targets = this.history.slice(0, idx + 1);
    for (const h of targets) {
      if (!h.undo) throw new Error(`「${h.title}」不支持回滚`);
    }
    for (const h of targets) {
      if (h.undo.kind === 'snapshot') {
        this.restoreSnapshot(h.undo.file);
      } else if (h.undo.kind === 'sql') {
        const db = this.requireOpen();
        for (const stmt of h.undo.statements) {
          db.prepare(stmt.sql).run(...stmt.params);
        }
        this.invalidate();
      }
    }
    const removed = this.history.slice(0, idx + 1);
    this.history = this.history.slice(idx + 1);
    for (const h of removed) {
      if (h.snapshot) {
        try {
          fs.unlinkSync(h.snapshot);
        } catch (_) {
          /* 忽略 */
        }
      }
    }
    return this.historyList();
  }


  /** 数据变更后使元信息缓存失效 */
  invalidate() {
    this.metaCache.clear();
  }

  listObjects() {
    const db = this.requireOpen();
    const rows = db
      .prepare(
        `SELECT name, type, sql FROM sqlite_master
         WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'
         ORDER BY type = 'view', name COLLATE NOCASE`
      )
      .all();
    return rows.map((r) => ({ name: r.name, type: r.type }));
  }

  tableMeta(table) {
    if (this.metaCache.has(table)) return this.metaCache.get(table);
    const db = this.requireOpen();
    const exists = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE name = ? AND type IN ('table','view')`)
      .get(table);
    if (!exists) throw new Error('数据表不存在：' + table);

    const columns = db
      .prepare(`PRAGMA table_info(${q(table)})`)
      .all()
      .map((c) => ({
        name: c.name,
        type: c.type || '',
        notnull: !!c.notnull,
        defaultValue: c.dflt_value,
        pk: c.pk,
      }));

    let hasRowid = false;
    try {
      db.prepare(`SELECT rowid AS __r FROM ${q(table)} LIMIT 1`).all();
      hasRowid = true;
    } catch (_) {
      hasRowid = false;
    }

    const pkColumns = columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);

    const meta = {
      table,
      columns,
      hasRowid,
      pkColumns: pkColumns.map((c) => c.name),
      editable: hasRowid || pkColumns.length > 0,
    };
    this.metaCache.set(table, meta);
    return meta;
  }

  rows({ table, limit = 100, offset = 0, filter = '', orderBy = '', orderDir = 'ASC' }) {
    const db = this.requireOpen();
    const meta = this.tableMeta(table);

    const where = [];
    const params = [];
    if (filter) {
      for (const c of meta.columns) {
        where.push(`CAST(${q(c.name)} AS TEXT) LIKE ?`);
        params.push('%' + filter + '%');
      }
    }
    const whereSql = where.length ? ' WHERE (' + where.join(' OR ') + ')' : '';

    const total = db
      .prepare(`SELECT COUNT(*) AS c FROM ${q(table)}${whereSql}`)
      .get(...params).c;

    let orderSql = '';
    const dir = String(orderDir).toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
    if (orderBy && meta.columns.some((c) => c.name === orderBy)) {
      orderSql = ` ORDER BY ${q(orderBy)} ${dir}`;
    } else if (meta.hasRowid) {
      orderSql = ' ORDER BY rowid ASC';
    }

    const selectList = meta.hasRowid ? 'rowid AS __rowid, *' : '*';
    const rows = db
      .prepare(
        `SELECT ${selectList} FROM ${q(table)}${whereSql}${orderSql} LIMIT ? OFFSET ?`
      )
      .all(...params, Number(limit) || 100, Number(offset) || 0)
      .map(normalizeRow);

    return {
      table,
      columns: meta.columns,
      hasRowid: meta.hasRowid,
      pkColumns: meta.pkColumns,
      editable: meta.editable,
      rows,
      total,
      limit: Number(limit) || 100,
      offset: Number(offset) || 0,
    };
  }

  buildKeyWhere(meta, key) {
    const clauses = [];
    const params = [];
    if (meta.hasRowid && key && key.rowid !== undefined && key.rowid !== null) {
      clauses.push('rowid = ?');
      const rv = key.rowid;
      params.push(typeof rv === 'string' && /^-?\d+$/.test(rv) ? Number(rv) : rv);
      return { sql: clauses.join(' AND '), params };
    }
    if (key && key.pk && meta.pkColumns.length) {
      for (const col of meta.pkColumns) {
        if (!(col in key.pk)) throw new Error('缺少主键列：' + col);
        clauses.push(`${q(col)} = ?`);
        params.push(key.pk[col]);
      }
      return { sql: clauses.join(' AND '), params };
    }
    throw new Error('该数据表没有可用的主键，无法定位记录');
  }

  updateCell({ table, key, column, value }) {
    const db = this.requireOpen();
    const meta = this.tableMeta(table);
    if (!meta.editable) throw new Error('该数据表为只读（无 rowid 或主键）');
    if (!meta.columns.some((c) => c.name === column)) throw new Error('列不存在：' + column);

    const where = this.buildKeyWhere(meta, key);
    const oldRow = db
      .prepare(`SELECT ${q(column)} AS v FROM ${q(table)} WHERE ${where.sql} LIMIT 1`)
      .get(...where.params);
    const oldValue = oldRow ? oldRow.v : null;

    const stmt = db.prepare(
      `UPDATE ${q(table)} SET ${q(column)} = ? WHERE ${where.sql}`
    );
    const res = stmt.run(value, ...where.params);
    this.invalidate();
    if (Number(res.changes) > 0) {
      this.record({
        kind: 'update',
        title: `更新 ${table}.${column}`,
        detail: `${previewValue(oldValue)} → ${previewValue(value)}`,
        snapshot: null,
        undo: {
          kind: 'sql',
          statements: [
            {
              sql: `UPDATE ${q(table)} SET ${q(column)} = ? WHERE ${where.sql}`,
              params: [oldValue, ...where.params],
            },
          ],
        },
      });
    }
    return { changes: Number(res.changes) };
  }

  insertRow({ table, values }) {
    const db = this.requireOpen();
    const meta = this.tableMeta(table);
    if (!meta.editable) throw new Error('该数据表为只读（视图不可写入）');

    const cols = [];
    const params = [];
    for (const c of meta.columns) {
      if (values && Object.prototype.hasOwnProperty.call(values, c.name)) {
        cols.push(q(c.name));
        params.push(values[c.name]);
      }
    }
    let sql;
    if (cols.length === 0) {
      sql = `INSERT INTO ${q(table)} DEFAULT VALUES`;
    } else {
      sql = `INSERT INTO ${q(table)} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
    }
    const res = db.prepare(sql).run(...params);
    this.invalidate();
    const rowid = normalize(res.lastInsertRowid);
    let undo = null;
    if (meta.hasRowid && rowid !== null && rowid !== undefined) {
      undo = {
        kind: 'sql',
        statements: [{ sql: `DELETE FROM ${q(table)} WHERE rowid = ?`, params: [rowid] }],
      };
    }
    this.record({
      kind: 'insert',
      title: `插入 ${table}`,
      detail: cols.length ? cols.map((c) => c.replace(/"/g, '')).join(', ') : '默认值',
      undo,
    });
    return { changes: Number(res.changes), rowid };
  }

  deleteRows({ table, keys }) {
    const db = this.requireOpen();
    const meta = this.tableMeta(table);
    if (!meta.editable) throw new Error('该数据表为只读（视图不可删除）');
    if (!Array.isArray(keys) || keys.length === 0) throw new Error('请先选择要删除的记录');

    const stmts = keys.map((key) => {
      const where = this.buildKeyWhere(meta, key);
      return { sql: `DELETE FROM ${q(table)} WHERE ${where.sql}`, params: where.params };
    });

    // 删除前先保存完整行，用于回滚
    const colNames = meta.columns.map((c) => c.name);
    const selectList = meta.hasRowid ? 'rowid AS __rowid, *' : '*';
    const captured = [];
    for (const key of keys) {
      const where = this.buildKeyWhere(meta, key);
      const row = db
        .prepare(`SELECT ${selectList} FROM ${q(table)} WHERE ${where.sql} LIMIT 1`)
        .get(...where.params);
      if (row) captured.push(row);
    }

    let changes = 0;
    db.exec('BEGIN');
    try {
      for (const s of stmts) {
        changes += Number(db.prepare(s.sql).run(...s.params).changes);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    this.invalidate();
    if (changes > 0) {
      const undoStatements = captured.map((row) => ({
        sql: `INSERT INTO ${q(table)} (${colNames.map((c) => q(c)).join(', ')}) VALUES (${colNames
          .map(() => '?')
          .join(', ')})`,
        params: colNames.map((c) => (row[c] === undefined ? null : row[c])),
      }));
      this.record({
        kind: 'delete',
        title: `删除 ${table}`,
        detail: `${changes} 条记录`,
        undo: { kind: 'sql', statements: undoStatements },
      });
    }
    return { changes };
  }

  runSQL(sql) {
    const db = this.requireOpen();
    const text = String(sql || '').trim();
    if (!text) throw new Error('请输入要执行的 SQL');
    const statements = splitStatements(text);
    if (!statements.length) throw new Error('请输入要执行的 SQL');

    let lastQuery = null;
    let changes = 0;
    let lastInsertRowid = null;

    const mutating = statements.some((s) => !classify(s).isQuery);
    const snap = mutating ? this.snapshot() : null;

    try {
      for (const stmt of statements) {
        const { isQuery } = classify(stmt);
        if (isQuery) {
          const prepared = db.prepare(stmt);
          let columns = [];
          if (typeof prepared.columns === 'function') {
            try {
              columns = prepared.columns().map((c) => c.name);
            } catch (_) {
              columns = [];
            }
          }
          const rows = prepared.all().map(normalizeRow);
          if (!columns.length && rows.length) columns = Object.keys(rows[0]);
          lastQuery = { columns, rows };
        } else {
          const res = db.prepare(stmt).run();
          changes += Number(res.changes);
          lastInsertRowid = normalize(res.lastInsertRowid);
        }
      }
    } catch (e) {
      if (snap) {
        try {
          fs.unlinkSync(snap);
        } catch (_) {
          /* 忽略 */
        }
      }
      throw e;
    }

    this.invalidate();
    const firstLine = text.split(/\r?\n/)[0].trim();
    this.record({
      kind: 'sql',
      title: mutating ? '执行 SQL' : '查询 SQL',
      detail: firstLine.slice(0, 80) + (statements.length > 1 ? `（共 ${statements.length} 条语句）` : ''),
      snapshot: snap,
      undo: mutating ? { kind: 'snapshot', file: snap } : null,
    });
    if (lastQuery) {
      return {
        type: 'query',
        columns: lastQuery.columns,
        rows: lastQuery.rows,
        changes,
        statements: statements.length,
      };
    }
    return {
      type: 'exec',
      columns: [],
      rows: [],
      changes,
      lastInsertRowid,
      statements: statements.length,
    };
  }

  tableInfo(table) {
    const db = this.requireOpen();
    const meta = this.tableMeta(table);
    const row = db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).get(table);
    let indexes = [];
    try {
      indexes = db
        .prepare(`PRAGMA index_list(${q(table)})`)
        .all()
        .map((i) => ({
          name: i.name,
          unique: !!i.unique,
          origin: i.origin,
          columns: db
            .prepare(`PRAGMA index_info(${q(i.name)})`)
            .all()
            .map((c) => c.name),
        }));
    } catch (_) {
      indexes = [];
    }
    let triggers = [];
    try {
      triggers = db
        .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?`)
        .all(table)
        .map((t) => ({ name: t.name, sql: t.sql }));
    } catch (_) {
      triggers = [];
    }
    return {
      table,
      type: (db.prepare(`SELECT type FROM sqlite_master WHERE name = ?`).get(table) || {}).type || 'table',
      sql: row ? row.sql : '',
      columns: meta.columns,
      indexes,
      triggers,
      hasRowid: meta.hasRowid,
      pkColumns: meta.pkColumns,
    };
  }

  /** 删除表（或视图），删除前生成快照以便回滚 */
  dropTable(table) {
    const db = this.requireOpen();
    const obj = db.prepare(`SELECT type FROM sqlite_master WHERE name = ?`).get(table);
    if (!obj) throw new Error('对象不存在：' + table);
    const snap = this.snapshot();
    try {
      db.exec(`DROP ${obj.type === 'view' ? 'VIEW' : 'TABLE'} ${q(table)}`);
    } catch (e) {
      try {
        fs.unlinkSync(snap);
      } catch (_) {
        /* 忽略 */
      }
      throw e;
    }
    this.invalidate();
    this.record({
      kind: 'drop',
      title: `删除${obj.type === 'view' ? '视图' : '数据表'} ${table}`,
      detail: '已整体删除',
      snapshot: snap,
      undo: { kind: 'snapshot', file: snap },
    });
    return { table };
  }

  /** 修改字段（名称 / 类型 / NOT NULL / 默认值），结构变更走快照回滚 */
  alterColumn({ table, column, newName, newType, notNull, defaultValue } = {}) {
    const db = this.requireOpen();
    const obj = db.prepare(`SELECT type, sql FROM sqlite_master WHERE name = ?`).get(table);
    if (!obj) throw new Error('数据表不存在：' + table);
    if (obj.type !== 'table') throw new Error('视图无法修改字段');

    const meta = this.tableMeta(table);
    const old = meta.columns.find((c) => c.name === column);
    if (!old) throw new Error('字段不存在：' + column);

    const name = String(newName === undefined || newName === null || newName === '' ? column : newName).trim();
    if (!name) throw new Error('字段名不能为空');
    if (name !== column && meta.columns.some((c) => c.name === name)) {
      throw new Error('已存在同名字段：' + name);
    }

    const normType = (t) => String(t || '').trim().replace(/\s+/g, ' ');
    const normDef = (d) => (d === null || d === undefined ? '' : String(d).trim());

    const oldType = normType(old.type);
    const nextType = newType === undefined ? oldType : normType(newType);
    const oldDef = normDef(old.defaultValue);
    const nextDef = defaultValue === undefined ? oldDef : normDef(defaultValue);
    const oldNotNull = !!old.notnull;
    const nextNotNull = notNull === undefined ? oldNotNull : !!notNull;

    for (const [label, val] of [['类型', nextType], ['默认值', nextDef]]) {
      if (/;|--|\/\*/.test(val)) throw new Error(label + '不能包含分号或注释');
    }

    const renamed = name !== column;
    const typeChanged = nextType.toLowerCase() !== oldType.toLowerCase();
    const nnChanged = nextNotNull !== oldNotNull;
    const defChanged = nextDef !== oldDef;

    if (!renamed && !typeChanged && !nnChanged && !defChanged) {
      return { table, column, changed: false };
    }

    // 仅重命名：SQLite 原生支持，索引 / 触发器会自动跟随
    if (renamed && !typeChanged && !nnChanged && !defChanged) {
      db.prepare(`ALTER TABLE ${q(table)} RENAME COLUMN ${q(column)} TO ${q(name)}`).run();
      this.invalidate();
      this.record({
        kind: 'alter',
        title: `重命名字段 ${table}.${column}`,
        detail: `${column} → ${name}`,
        undo: {
          kind: 'sql',
          statements: [{ sql: `ALTER TABLE ${q(table)} RENAME COLUMN ${q(name)} TO ${q(column)}`, params: [] }],
        },
      });
      return { table, column: name, changed: true };
    }

    const snap = this.snapshot();
    let fkWasOn = false;
    try {
      try {
        fkWasOn = !!db.prepare('PRAGMA foreign_keys').get().foreign_keys;
      } catch (_) {
        fkWasOn = false;
      }
      try {
        db.exec('PRAGMA foreign_keys = OFF');
      } catch (_) {
        /* 忽略 */
      }
      db.exec('BEGIN');
      try {
        // 先改名，让 SQLite 同步改写索引 / 触发器里的列名
        if (renamed) db.exec(`ALTER TABLE ${q(table)} RENAME COLUMN ${q(column)} TO ${q(name)}`);

        const fresh = db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).get(table);
        const parsed = parseCreateTable(fresh && fresh.sql ? fresh.sql : '');
        const segs = splitTopLevel(parsed.body);
        let hit = false;
        const rebuilt = segs.map((seg) => {
          const trimmed = seg.trim();
          if (!trimmed) return seg;
          if (/^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN)\b/i.test(maskLiterals(trimmed))) return seg;
          const def = splitColumnDef(seg);
          if (def.name !== name) return seg;
          hit = true;
          const parts = [q(name)];
          if (nextType) parts.push(nextType);
          const cons = rebuildColumnConstraints(def.constraints, {
            notNull: nextNotNull,
            defaultValue: nextDef,
          });
          if (cons) parts.push(cons);
          return '  ' + parts.join(' ');
        });
        if (!hit) throw new Error('未能在建表语句中定位字段：' + name);

        let copyCols = meta.columns.map((c) => c.name);
        try {
          const xinfo = db.prepare(`PRAGMA table_xinfo(${q(table)})`).all();
          if (xinfo.length) copyCols = xinfo.filter((c) => !c.hidden).map((c) => c.name);
        } catch (_) {
          /* 旧版本不支持 table_xinfo 时退回 table_info */
        }
        const indexRows = db
          .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`)
          .all(table);
        const triggerRows = db
          .prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?`)
          .all(table);

        const tmp = `__sqlite_glass_tmp_${Date.now().toString(36)}`;
        db.exec(buildCreateTableSql(tmp, rebuilt, parsed.tail));
        const colList = copyCols.map(q).join(', ');
        db.exec(`INSERT INTO ${q(tmp)} (${colList}) SELECT ${colList} FROM ${q(table)}`);
        db.exec(`DROP TABLE ${q(table)}`);
        db.exec(`ALTER TABLE ${q(tmp)} RENAME TO ${q(table)}`);
        for (const row of indexRows) db.exec(row.sql);
        for (const row of triggerRows) db.exec(row.sql);
        db.exec('COMMIT');
      } catch (e) {
        try {
          db.exec('ROLLBACK');
        } catch (_) {
          /* 忽略 */
        }
        throw e;
      }
    } catch (e) {
      try {
        fs.unlinkSync(snap);
      } catch (_) {
        /* 忽略 */
      }
      this.invalidate();
      throw e;
    } finally {
      if (fkWasOn) {
        try {
          db.exec('PRAGMA foreign_keys = ON');
        } catch (_) {
          /* 忽略 */
        }
      }
    }

    this.invalidate();
    const parts = [];
    if (renamed) parts.push(`${column} → ${name}`);
    if (typeChanged) parts.push(`${oldType || '无类型'} → ${nextType || '无类型'}`);
    if (nnChanged) parts.push(nextNotNull ? '改为 NOT NULL' : '改为可空');
    if (defChanged) parts.push(nextDef ? `默认值 ${nextDef}` : '移除默认值');
    this.record({
      kind: 'alter',
      title: `修改字段 ${table}.${column}`,
      detail: parts.join(' · '),
      snapshot: snap,
      undo: { kind: 'snapshot', file: snap },
    });
    return { table, column: name, changed: true };
  }

  /** 取出待导出的行（keys 为空则导出整表） */
  exportRows(table, keys) {
    const db = this.requireOpen();
    const meta = this.tableMeta(table);
    const selectList = meta.hasRowid ? 'rowid AS __rowid, *' : '*';
    if (!keys || !keys.length) {
      return {
        columns: meta.columns,
        rows: db.prepare(`SELECT ${selectList} FROM ${q(table)}`).all(),
      };
    }
    const rows = [];
    for (const key of keys) {
      const where = this.buildKeyWhere(meta, key);
      const row = db
        .prepare(`SELECT ${selectList} FROM ${q(table)} WHERE ${where.sql} LIMIT 1`)
        .get(...where.params);
      if (row) rows.push(row);
    }
    return { columns: meta.columns, rows };
  }

  /** 导出为 INSERT 语句 */
  exportSQL(table, keys) {
    const { columns, rows } = this.exportRows(table, keys);
    const lines = [
      `-- ${table}：共 ${rows.length} 条记录，导出于 ${new Date().toLocaleString('zh-CN')}`,
    ];
    for (const row of rows) {
      const cols = columns.map((c) => q(c.name)).join(', ');
      const vals = columns.map((c) => sqlLiteral(row[c.name])).join(', ');
      lines.push(`INSERT INTO ${q(table)} (${cols}) VALUES (${vals});`);
    }
    return lines.join('\n') + '\n';
  }

  /** 导出为 JSON 文本 */
  exportJSON(table, keys) {
    const { columns, rows } = this.exportRows(table, keys);
    const data = rows.map((row) => {
      const obj = {};
      for (const c of columns) obj[c.name] = jsonValue(row[c.name]);
      return obj;
    });
    return JSON.stringify(data, null, 2) + '\n';
  }

  /** 导出整表数据为 CSV 文本 */
  exportCSV(table, keys) {
    const { columns: realCols, rows } = this.exportRows(table, keys);
    const esc = (v) => {
      if (v === null || v === undefined) return '';
      let s;
      if (typeof v === 'bigint') s = v.toString();
      else if (v instanceof Uint8Array) s = '0x' + Buffer.from(v).toString('hex');
      else s = String(v);
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const lines = [realCols.map((c) => esc(c.name)).join(',')];
    for (const r of rows) {
      lines.push(realCols.map((c) => esc(r[c.name])).join(','));
    }
    return '\ufeff' + lines.join('\r\n');
  }
}

module.exports = { DbManager };
