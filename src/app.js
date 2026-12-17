'use strict';

/* ================= 基础工具 ================= */
const $ = (sel) => document.querySelector(sel);
const ipc = window.api;

const state = {
  mode: 'none', // 'db' | 'json' | 'none'
  file: null,
  fileName: null,
  objects: [],
  table: null,
  tab: 'data',
  page: 0,
  pageSize: 100,
  filter: '',
  data: null,
  selection: new Set(),
  structLoadedFor: null,
  structInfo: null,
  history: [],
  json: null,
  pendingSql: null,
};

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmt = (n) => (typeof n === 'number' ? n.toLocaleString('zh-CN') : n);

async function call(promise) {
  const res = await promise;
  if (!res || res.ok !== true) throw new Error((res && res.error) || '操作失败');
  return res.data;
}

/* ================= Toast ================= */
function toast(message, kind = 'ok') {
  const el = document.createElement('div');
  el.className = 'toast' + (kind === 'err' ? ' err' : kind === 'info' ? ' info' : '');
  el.innerHTML = `<i></i><span>${esc(message)}</span>`;
  $('#toasts').appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 260);
  }, kind === 'err' ? 5200 : 2600);
}

function reportError(e) {
  toast(e && e.message ? e.message : String(e), 'err');
}

/* ================= 弹窗 ================= */
const modalRoot = $('#modalRoot');

function openModal({ kicker = '', title = '', body = '', foot = '', wide = false }) {
  $('#modalKicker').textContent = kicker;
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = body;
  $('#modalFoot').innerHTML = foot;
  $('#modal').style.width = wide ? '640px' : '540px';
  modalRoot.classList.remove('hidden');
  return { body: $('#modalBody'), foot: $('#modalFoot') };
}

function closeModal() {
  modalRoot.classList.add('hidden');
}

/** 通用确认框，返回 Promise<boolean> */
function askConfirm({ kicker = '', title, desc, okText = '确定', danger = false }) {
  return new Promise((resolve) => {
    openModal({
      kicker,
      title,
      body: `<p class="modal-desc">${desc}</p>`,
      foot: `<button class="btn" id="mCancel">取消</button><button class="btn ${danger ? 'danger' : 'primary'}" id="mOk">${esc(okText)}</button>`,
    });
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey, true);
      closeModal();
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') finish(false);
    };
    document.addEventListener('keydown', onKey, true);
    $('#mCancel').addEventListener('click', () => finish(false));
    $('#mOk').addEventListener('click', () => finish(true));
    $('#modalBackdrop').onclick = () => finish(false);
    $('#modalClose').onclick = () => finish(false);
  });
}

$('#modalBackdrop').addEventListener('click', closeModal);
$('#modalClose').addEventListener('click', closeModal);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !modalRoot.classList.contains('hidden')) closeModal();
});

/* ================= 数据库打开/关闭 ================= */
function showEmpty() {
  state.mode = 'none';
  $('#emptyState').classList.remove('hidden');
  $('#mainState').classList.add('hidden');
  $('#jsonState').classList.add('hidden');
  $('#dbChip').classList.add('hidden');
  $('#objLabel').classList.remove('hidden');
  $('#objList').classList.remove('hidden');
  $('#jsonKeysLabel').classList.add('hidden');
  $('#jsonKeyList').classList.add('hidden');
  $('#objSearch').disabled = false;
  $('#objSearch').placeholder = '筛选数据表';
}

function applyOpened(info) {
  state.mode = 'db';
  state.file = info.file;
  state.fileName = info.fileName;
  state.table = null;
  state.page = 0;
  state.filter = '';
  state.selection.clear();
  state.data = null;
  state.structLoadedFor = null;
  state.structInfo = null;
  state.json = null;
  closeHistory();
  hideExportMenu();

  $('#dbChip').classList.remove('hidden');
  $('#dbChipName').textContent = info.fileName;
  $('#dbChip').title = info.file;
  $('#sideFoot').innerHTML = `<svg viewBox="0 0 24 24"><use href="#i-db"/></svg><span title="${esc(info.file)}">${esc(info.file)}</span>`;

  $('#emptyState').classList.add('hidden');
  $('#jsonState').classList.add('hidden');
  $('#mainState').classList.remove('hidden');
  $('#objLabel').classList.remove('hidden');
  $('#objList').classList.remove('hidden');
  $('#jsonKeysLabel').classList.add('hidden');
  $('#jsonKeyList').classList.add('hidden');
  $('#objSearch').disabled = false;
  $('#objSearch').placeholder = '筛选数据表';
  $('#rowSearch').value = '';
  $('#objSearch').value = '';

  loadObjects(true);
  refreshHistory();
  if (state.pendingSql != null) {
    switchTab('sql');
    $('#sqlInput').value = state.pendingSql;
    updateSqlHighlight();
    state.pendingSql = null;
  }
  toast('已打开 ' + info.fileName);
}

const isJsonPath = (file) => /\.(json|geojson|jsonc)$/i.test(file);
const isSqlPath = (file) => /\.sql$/i.test(file);

/** 统一打开入口：按扩展名分发到数据库 / JSON / SQL 脚本 */
async function openAnyFile(file) {
  if (isJsonPath(file)) return openJsonPath(file, true);
  if (isSqlPath(file)) return openSqlPath(file);
  const info = await call(ipc.openPath(file));
  applyOpened(info);
}

async function openSqlPath(file) {
  try {
    const res = await call(ipc.readSqlPath(file));
    if (state.mode === 'db' && state.file) {
      state.pendingSql = null;
      switchTab('sql');
      $('#sqlInput').value = res.content;
      updateSqlHighlight();
      $('#sqlInput').focus();
      toast(`已载入 ${res.fileName}，Ctrl + Enter 执行`, 'info');
    } else {
      state.pendingSql = res.content;
      toast(`已载入 ${res.fileName}，请先打开一个数据库`, 'info');
    }
  } catch (e) {
    reportError(e);
  }
}

async function openDb() {
  if (!(await guardJsonDirty())) return;
  try {
    const picked = await call(ipc.pickOpenFile());
    if (picked) await openAnyFile(picked.file);
  } catch (e) {
    reportError(e);
  }
}

/** 「新建」入口：可选新建数据库或 JSON 文件 */
function createNew() {
  openModal({
    kicker: '新建',
    title: '新建文件',
    body: `
      <div class="new-pick">
        <button class="new-item" data-kind="db">
          <svg viewBox="0 0 24 24"><use href="#i-db"/></svg>
          <span><b>SQLite 数据库</b><em>.db / .sqlite / .sqlite3</em></span>
        </button>
        <button class="new-item" data-kind="json">
          <svg viewBox="0 0 24 24"><use href="#i-brace"/></svg>
          <span><b>JSON 文件</b><em>.json，创建后直接编辑</em></span>
        </button>
      </div>`,
    foot: `<button class="btn" id="mCancel">取消</button>`,
  });
  $('#mCancel').addEventListener('click', closeModal);
  $('#modalBody').querySelectorAll('.new-item').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const kind = btn.dataset.kind;
      closeModal();
      if (kind === 'db') await createDb();
      else await createJson();
    });
  });
}

async function createJson() {
  if (!(await guardJsonDirty())) return;
  try {
    const res = await call(ipc.jsonCreate());
    if (res) loadJsonDoc(res);
  } catch (e) {
    reportError(e);
  }
}

async function createDb() {
  if (!(await guardJsonDirty())) return;
  try {
    const info = await call(ipc.createDialog());
    if (info) {
      applyOpened(info);
      switchTab('sql');
      $('#sqlInput').value = 'CREATE TABLE 示例 (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  name TEXT NOT NULL,\n  created_at TEXT DEFAULT CURRENT_TIMESTAMP\n);';
      updateSqlHighlight();
      toast('数据库已创建，可在 SQL 控制台执行建表语句', 'info');
    }
  } catch (e) {
    reportError(e);
  }
}

/* ================= 对象列表 ================= */
async function loadObjects(pickFirst = false) {
  sqlColCache = Object.create(null);
  if (!state.file) return;
  try {
    state.objects = await call(ipc.list());
    warmSqlColCache();
  } catch (e) {
    reportError(e);
    return;
  }
  renderObjectList();
  if (pickFirst && !state.table) {
    const first = state.objects.find((o) => o.type === 'table') || state.objects[0];
    if (first) selectTable(first.name);
    else renderNoTables();
  }
}

function renderObjectList() {
  const q = $('#objSearch').value.trim().toLowerCase();
  const list = state.objects.filter((o) => !q || o.name.toLowerCase().includes(q));
  $('#objCount').textContent = state.objects.length;

  if (!state.objects.length) {
    $('#objList').innerHTML = '<div class="obj empty-tip">暂无数据表</div>';
    return;
  }
  if (!list.length) {
    $('#objList').innerHTML = '<div class="obj empty-tip">没有匹配的表</div>';
    return;
  }
  $('#objList').innerHTML = list
    .map(
      (o) => `<div class="obj${o.name === state.table ? ' active' : ''}" data-table="${esc(o.name)}">
        <svg viewBox="0 0 24 24"><use href="#${o.type === 'view' ? 'i-view' : 'i-table'}"/></svg>
        <span class="name" title="${esc(o.name)}">${esc(o.name)}</span>
        ${o.type === 'view' ? '<span class="badge">视图</span>' : ''}
      </div>`
    )
    .join('');
}

function renderNoTables() {
  state.data = null;
  state.structInfo = null;
  $('#tableTitle').textContent = '空数据库';
  $('#crumbType').textContent = '数据库';
  $('#tableSub').textContent = '还没有任何数据表，切换到 SQL 控制台创建';
  $('#gridHead').innerHTML = '';
  $('#gridBody').innerHTML = '';
  $('#gridEmpty').classList.remove('hidden');
  $('#gridEmpty').textContent = '这个数据库里还没有数据表';
  $('#pagerInfo').textContent = '—';
  $('#pageLabel').textContent = '1 / 1';
  $('#structBody').innerHTML = '';
  switchTab('sql');
}

/* ================= 选择表 ================= */
function selectTable(name) {
  state.table = name;
  state.page = 0;
  state.selection.clear();
  state.structLoadedFor = null;
  state.structInfo = null;
  hideExportMenu();
  renderObjectList();
  const obj = state.objects.find((o) => o.name === name);
  $('#crumbType').textContent = obj && obj.type === 'view' ? '视图' : '数据表';
  $('#tableTitle').textContent = name;
  $('#tableTitle').title = name;
  updateSelectionUI();
  loadRows();
  if (state.tab === 'structure') loadStructure();
  if (state.tab === 'sql' && !$('#sqlInput').value.trim()) {
    $('#sqlInput').value = `SELECT * FROM "${name.replace(/"/g, '""')}" LIMIT 100;`;
    updateSqlHighlight();
  }
}

/* ================= 数据表渲染 ================= */
async function loadRows() {
  if (!state.table) return;
  try {
    const data = await call(
      ipc.rows({
        table: state.table,
        limit: state.pageSize,
        offset: state.page * state.pageSize,
        filter: state.filter,
      })
    );
    state.data = data;
    renderGrid(data);
    renderPager(data);
  } catch (e) {
    reportError(e);
  }
}

function rowKeyOf(row, data) {
  if (data.hasRowid && row.__rowid !== undefined && row.__rowid !== null) return 'r' + row.__rowid;
  if (data.pkColumns.length) return 'p' + data.pkColumns.map((c) => JSON.stringify(row[c])).join('|');
  return null;
}

function apiKeyOf(row, data) {
  if (data.hasRowid && row.__rowid !== undefined && row.__rowid !== null) return { rowid: row.__rowid };
  if (data.pkColumns.length) {
    const pk = {};
    for (const c of data.pkColumns) pk[c] = row[c];
    return { pk };
  }
  return null;
}

function cellHtml(v) {
  if (v === null || v === undefined) return '<td class="null">NULL</td>';
  if (typeof v === 'object' && v.__blob) return `<td class="blob" title="二进制数据">&lt;BLOB ${v.size} B&gt;</td>`;
  if (typeof v === 'number') return `<td class="num">${esc(fmt(v))}</td>`;
  const text = String(v);
  return `<td title="${esc(text)}">${text === '' ? '<span style="opacity:.35">(空字符串)</span>' : esc(text)}</td>`;
}

function renderGrid(data) {
  const cols = data.columns;
  $('#tableSub').textContent = `共 ${fmt(data.total)} 条记录 · ${cols.length} 个字段`;
  $('#gridHead').innerHTML =
    `<tr>
      <th class="check"><input type="checkbox" id="checkAll" /></th>
      <th class="idx">#</th>
      ${cols
        .map(
          (c) => `<th>
        <div class="th-inner"><span class="th-name">${esc(c.name)}</span>${c.pk ? '<span class="pk">PK</span>' : ''}</div>
        <div class="th-type">${esc(c.type || 'blob')}</div>
      </th>`
        )
        .join('')}
    </tr>`;

  if (!data.rows.length) {
    $('#gridBody').innerHTML = '';
    $('#gridEmpty').classList.remove('hidden');
    $('#gridEmpty').textContent = state.filter ? '没有匹配的记录' : '这张表还没有数据';
    $('#checkAll').checked = false;
    $('#checkAll').disabled = true;
    return;
  }
  $('#gridEmpty').classList.add('hidden');

  $('#gridBody').innerHTML = data.rows
    .map((row, i) => {
      const key = rowKeyOf(row, data);
      const checked = key && state.selection.has(key);
      return `<tr data-key="${key ? esc(key) : ''}" data-row="${i}" class="${checked ? 'selected' : ''}">
        <td class="check"><input type="checkbox" class="row-check" ${checked ? 'checked' : ''} ${key ? '' : 'disabled'} /></td>
        <td class="idx">${state.page * state.pageSize + i + 1}</td>
        ${cols.map((c) => cellHtml(row[c.name])).join('')}
      </tr>`;
    })
    .join('');

  const allChecked = data.rows.every((r) => state.selection.has(rowKeyOf(r, data)));
  const checkAll = $('#checkAll');
  checkAll.checked = allChecked;
  checkAll.disabled = !data.editable;
}

function renderPager(data) {
  const pageCount = Math.max(1, Math.ceil(data.total / state.pageSize));
  const from = data.total === 0 ? 0 : state.page * state.pageSize + 1;
  const to = Math.min(data.total, state.page * state.pageSize + data.rows.length);
  $('#pagerInfo').textContent = data.total ? `显示第 ${fmt(from)} – ${fmt(to)} 条，共 ${fmt(data.total)} 条` : '没有记录';
  $('#pageLabel').textContent = `${state.page + 1} / ${pageCount}`;
  $('#prevPage').disabled = state.page <= 0;
  $('#nextPage').disabled = state.page + 1 >= pageCount;
}

/* ================= 选择状态 ================= */
function updateSelectionUI() {
  const n = state.selection.size;
  $('#btnDelete').disabled = n === 0;
  $('#delCount').textContent = n ? ` (${n})` : '';
  const tip = $('#exportTip');
  if (tip) tip.textContent = n ? `已选中 ${n} 条 · 仅导出选中记录` : '未选择记录时导出整表';
}

function toggleRowSelection(key, on) {
  if (!key) return;
  if (on) state.selection.add(key);
  else state.selection.delete(key);
  const tr = [...$('#gridBody').children].find((el) => el.dataset.key === key);
  if (tr) tr.classList.toggle('selected', on);
  const boxes = [...document.querySelectorAll('.row-check')];
  $('#checkAll').checked = boxes.length > 0 && boxes.every((b) => b.checked);
  updateSelectionUI();
}

/* ================= 单元格编辑 ================= */
function openCellEditor(tr, colIndex) {
  const data = state.data;
  if (!data || !data.editable) {
    toast('这张表没有可用主键，无法编辑', 'err');
    return;
  }
  const table = state.table;
  const cols = data.columns.filter((c) => c.name !== '__rowid');
  const col = cols[colIndex];
  if (!col) return;
  const row = data.rows[Number(tr.dataset.row)];
  if (!row) return;

  const raw = row[col.name];
  if (raw && typeof raw === 'object' && raw.__blob) {
    toast('二进制（BLOB）字段暂不支持编辑', 'err');
    return;
  }
  const isNull = raw === null || raw === undefined;
  const key = apiKeyOf(row, data);

  const { foot } = openModal({
    kicker: `${table} · ${col.type || 'text'}`,
    title: `编辑 ${col.name}`,
    body: `
      <div class="field">
        <div class="field-label">值<span class="mono">${col.notnull ? 'NOT NULL' : ''}${col.pk ? ' · PRIMARY KEY' : ''}</span></div>
        <textarea class="field-area" id="cellValue" spellcheck="false">${esc(isNull ? '' : String(raw))}</textarea>
      </div>
      <div class="field-row">
        <button class="null-chip${isNull ? ' on' : ''}" id="nullToggle">NULL</button>
        <span style="font-size:11.5px;color:var(--text-3)">设为 NULL 后将清空该单元格</span>
      </div>`,
    foot: `<button class="btn" id="mCancel">取消</button><button class="btn primary" id="mSave">保存</button>`,
  });

  const valueEl = $('#cellValue');
  const nullBtn = $('#nullToggle');
  let nullMode = isNull;
  const syncNull = () => {
    nullBtn.classList.toggle('on', nullMode);
    valueEl.disabled = nullMode;
    if (nullMode) valueEl.value = '';
  };
  syncNull();
  nullBtn.addEventListener('click', () => {
    nullMode = !nullMode;
    syncNull();
    valueEl.focus();
  });
  $('#mCancel').addEventListener('click', closeModal);
  if (foot) valueEl.focus();

  $('#mSave').addEventListener('click', async () => {
    const value = nullMode ? null : valueEl.value;
    try {
      await call(ipc.updateCell({ table, key, column: col.name, value }));
      closeModal();
      toast('已更新 ' + col.name);
      state.structLoadedFor = null;
      loadRows();
      refreshHistory();
    } catch (e) {
      reportError(e);
    }
  });
  valueEl.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') $('#mSave').click();
  });
}

/* ================= 新增记录 ================= */
function openInsertDialog() {
  const data = state.data;
  if (!state.table) return;
  if (data && !data.editable) {
    toast('该表为只读，无法新增记录', 'err');
    return;
  }
  const cols = data ? data.columns : [];
  if (!cols.length) return;

  const rowsHtml = cols
    .map((c, i) => {
      const autoPk = c.pk === 1 && /INT/i.test(c.type || '');
      const hasDefault = c.defaultValue !== null && c.defaultValue !== undefined;
      const startNull = autoPk || (!hasDefault && !c.notnull);
      const startValue = hasDefault && !autoPk ? String(c.defaultValue).replace(/^'(.*)'$/, '$1') : '';
      return `<div class="field" data-col="${esc(c.name)}">
        <div class="field-label">${esc(c.name)}<span class="mono">${esc(c.type || 'text')}${c.notnull ? ' NOT NULL' : ''}${c.pk ? ' PK' : ''}</span></div>
        <div class="field-row">
          <input class="field-input" data-i="${i}" value="${esc(startValue)}" ${startNull ? 'disabled' : ''} spellcheck="false" />
          <button class="null-chip${startNull ? ' on' : ''}" data-null="${i}" title="切换 NULL">NULL</button>
        </div>
      </div>`;
    })
    .join('');

  openModal({
    kicker: state.table,
    title: '新增记录',
    body: `<div class="form-grid">${rowsHtml}</div>`,
    foot: `<button class="btn" id="mCancel">取消</button><button class="btn primary" id="mSave">插入</button>`,
    wide: true,
  });

  const nullState = cols.map((c) => {
    const autoPk = c.pk === 1 && /INT/i.test(c.type || '');
    const hasDefault = c.defaultValue !== null && c.defaultValue !== undefined;
    return autoPk || (!hasDefault && !c.notnull);
  });

  document.querySelectorAll('[data-null]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const i = Number(btn.dataset.null);
      nullState[i] = !nullState[i];
      btn.classList.toggle('on', nullState[i]);
      const input = document.querySelector(`.field-input[data-i="${i}"]`);
      input.disabled = nullState[i];
      if (nullState[i]) input.value = '';
      else input.focus();
    });
  });

  $('#mCancel').addEventListener('click', closeModal);
  $('#mSave').addEventListener('click', async () => {
    const values = {};
    cols.forEach((c, i) => {
      const input = document.querySelector(`.field-input[data-i="${i}"]`);
      values[c.name] = nullState[i] ? null : input.value;
    });
    try {
      await call(ipc.insertRow({ table: state.table, values }));
      closeModal();
      toast('记录已插入');
      state.structLoadedFor = null;
      loadRows();
      refreshHistory();
    } catch (e) {
      reportError(e);
    }
  });
}

/* ================= 删除记录 ================= */
function openDeleteConfirm() {
  const data = state.data;
  if (!data || state.selection.size === 0) return;
  const keys = [];
  for (const row of data.rows) {
    const k = rowKeyOf(row, data);
    if (k && state.selection.has(k)) keys.push(apiKeyOf(row, data));
  }
  if (!keys.length) return;

  openModal({
    kicker: state.table,
    title: '删除记录',
    body: `<p class="modal-desc">即将删除 <b>${keys.length}</b> 条记录。删除后可以在“操作记录”中回滚。</p>`,
    foot: `<button class="btn" id="mCancel">取消</button><button class="btn danger" id="mDel">删除</button>`,
  });

  $('#mCancel').addEventListener('click', closeModal);
  $('#mDel').addEventListener('click', async () => {
    try {
      const res = await call(ipc.deleteRows({ table: state.table, keys }));
      closeModal();
      state.selection.clear();
      updateSelectionUI();
      toast(`已删除 ${res.changes} 条记录`);
      loadRows();
      refreshHistory();
    } catch (e) {
      reportError(e);
    }
  });
}

/* ================= 结构页 ================= */
async function loadStructure() {
  if (!state.table) return;
  const table = state.table;
  try {
    const info = await call(ipc.tableInfo(table));
    if (state.table !== table) return;
    state.structLoadedFor = table;
    state.structInfo = info;

    const isView = info.type === 'view';
    const colRows = info.columns
      .map(
        (c) => `<tr>
          <td>${esc(c.name)}</td>
          <td class="mono">${esc(c.type || '—')}</td>
          <td>${c.pk ? '<span class="tag pk">PK</span>' : ''}${c.notnull ? '<span class="tag nn">NOT NULL</span>' : ''}${!c.notnull && !c.pk ? '<span class="tag">可空</span>' : ''}</td>
          <td class="mono">${c.defaultValue === null || c.defaultValue === undefined ? '—' : esc(c.defaultValue)}</td>
          <td class="col-ops">${isView ? '' : `<button class="btn sm" data-edit-col="${esc(c.name)}">编辑</button>`}</td>
        </tr>`
      )
      .join('');

    const idxHtml = info.indexes.length
      ? info.indexes
          .map(
            (i) => `<tr><td>${esc(i.name)}</td><td class="mono">${esc(i.columns.filter(Boolean).join(', '))}</td><td>${i.unique ? '<span class="tag">UNIQUE</span>' : '<span class="tag">普通</span>'}</td></tr>`
          )
          .join('')
      : '<tr><td colspan="3" style="color:var(--text-3)">暂无索引</td></tr>';

    $('#structBody').innerHTML = `
      <div class="card">
        <div class="card-head"><h4>${isView ? '视图定义' : '建表语句'}</h4><span class="hint">可编辑 · Ctrl + Enter 应用</span></div>
        <textarea class="struct-sql" id="structSql" spellcheck="false">${esc(info.sql || '')}</textarea>
        <div class="struct-bar">
          <button class="btn sm primary" id="btnApplyStructSql"><svg viewBox="0 0 24 24"><use href="#i-check"/></svg>应用修改</button>
          <button class="btn sm" id="btnResetStructSql">还原</button>
          <span class="sql-status" id="structSqlStatus">${info.hasRowid ? 'rowid 表' : 'WITHOUT ROWID'}</span>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h4>字段</h4><span class="hint">${info.columns.length} 列${isView ? '' : ' · 可修改名称 / 类型 / 约束'}</span></div>
        <table class="cols">
          <thead><tr><th style="width:22%">名称</th><th style="width:18%">类型</th><th style="width:26%">约束</th><th>默认值</th><th style="width:76px">操作</th></tr></thead>
          <tbody>${colRows}</tbody>
        </table>
      </div>
      <div class="card">
        <div class="card-head"><h4>索引</h4><span class="hint">${info.indexes.length} 个</span></div>
        <table class="cols">
          <thead><tr><th style="width:38%">名称</th><th>列</th><th style="width:20%">类型</th></tr></thead>
          <tbody>${idxHtml}</tbody>
        </table>
      </div>
      ${info.triggers.length ? `<div class="card"><div class="card-head"><h4>触发器</h4></div><pre class="sql">${esc(info.triggers.map((t) => t.sql).join('\n\n'))}</pre></div>` : ''}
      <div class="card danger-card">
        <div class="card-head"><h4>删除${isView ? '视图' : '数据表'}</h4><span class="hint">可在操作记录中回滚</span></div>
        <div class="danger-row">
          <span>将删除 “${esc(table)}” 以及它的全部数据与索引</span>
          <button class="btn sm danger" id="btnDropTable"><svg viewBox="0 0 24 24"><use href="#i-trash"/></svg>删除</button>
        </div>
      </div>`;

    const sqlEl = $('#structSql');
    sqlEl.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        applyStructSql();
      }
    });
    $('#btnResetStructSql').addEventListener('click', () => {
      sqlEl.value = info.sql || '';
      const st = $('#structSqlStatus');
      st.className = 'sql-status';
      st.textContent = '已还原';
    });
    $('#btnApplyStructSql').addEventListener('click', applyStructSql);
    $('#btnDropTable').addEventListener('click', dropCurrentTable);
  } catch (e) {
    reportError(e);
  }
}

/** 打开字段编辑弹窗（名称 / 类型 / NOT NULL / 默认值） */
function openColumnEditor(column) {
  const info = state.structInfo;
  if (!info) return;
  const col = info.columns.find((c) => c.name === column);
  if (!col) return;

  const defVal =
    col.defaultValue === null || col.defaultValue === undefined ? '' : String(col.defaultValue);

  openModal({
    kicker: info.table,
    title: '编辑字段',
    body: `
      <div class="form-grid">
        <div class="field">
          <div class="field-label">字段名</div>
          <input class="field-input" id="colName" value="${esc(col.name)}" spellcheck="false" />
        </div>
        <div class="field">
          <div class="field-label">类型<span class="mono">可留空</span></div>
          <input class="field-input" id="colType" value="${esc(col.type || '')}" spellcheck="false" list="colTypeList" />
          <datalist id="colTypeList">
            <option value="INTEGER"></option><option value="TEXT"></option><option value="REAL"></option>
            <option value="BLOB"></option><option value="NUMERIC"></option><option value="BOOLEAN"></option>
            <option value="DATETIME"></option><option value="VARCHAR(255)"></option><option value="DECIMAL(10,2)"></option>
          </datalist>
        </div>
        <div class="field">
          <div class="field-label">默认值<span class="mono">SQL 字面量：0、'abc'、CURRENT_TIMESTAMP</span></div>
          <input class="field-input" id="colDefault" value="${esc(defVal)}" spellcheck="false" />
        </div>
        <div class="field-row">
          <button class="null-chip${col.notnull ? ' on' : ''}" id="colNotNull">NOT NULL</button>
          <span style="font-size:11.5px;color:var(--text-3)">${col.pk ? '主键约束会自动保留' : '允许为空时不要开启'}</span>
        </div>
      </div>
      <p class="modal-desc" style="font-size:12px">主键、唯一、外键、检查等约束会保留。修改类型或约束会重建数据表，可通过“操作记录”回滚。</p>`,
    foot: `<button class="btn" id="mCancel">取消</button><button class="btn primary" id="mSave">保存</button>`,
  });

  let notNull = !!col.notnull;
  const nnBtn = $('#colNotNull');
  nnBtn.addEventListener('click', () => {
    notNull = !notNull;
    nnBtn.classList.toggle('on', notNull);
  });

  $('#mCancel').addEventListener('click', closeModal);
  $('#colName').focus();
  $('#colName').select();

  $('#mSave').addEventListener('click', async () => {
    const name = $('#colName').value.trim();
    if (!name) {
      toast('字段名不能为空', 'err');
      return;
    }
    const btn = $('#mSave');
    btn.disabled = true;
    try {
      const res = await call(
        ipc.alterColumn({
          table: info.table,
          column: col.name,
          newName: name,
          newType: $('#colType').value.trim(),
          notNull,
          defaultValue: $('#colDefault').value.trim(),
        })
      );
      closeModal();
      toast(res && res.changed ? '字段已更新' : '没有变化');
      state.structLoadedFor = null;
      await afterMutation();
    } catch (e) {
      reportError(e);
      btn.disabled = false;
    }
  });

  $('#colName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#mSave').click();
  });
  $('#colType').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#mSave').click();
  });
  $('#colDefault').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#mSave').click();
  });
}

/** 应用结构页中编辑后的 SQL（自动快照，可回滚） */
async function applyStructSql() {
  const el = $('#structSql');
  if (!el) return;
  const text = el.value.trim();
  const base = (state.structInfo && state.structInfo.sql ? state.structInfo.sql : '').trim();
  const status = $('#structSqlStatus');
  if (!text) {
    status.className = 'sql-status err';
    status.textContent = 'SQL 不能为空';
    return;
  }
  if (text === base) {
    status.className = 'sql-status';
    status.textContent = '内容没有修改';
    return;
  }
  const btn = $('#btnApplyStructSql');
  btn.disabled = true;
  try {
    const res = await execSqlText(text, status);
    toast('结构已更新' + (res.changes ? ` · 影响 ${fmt(res.changes)} 行` : ''));
    await afterMutation();
  } catch (e) {
    status.className = 'sql-status err';
    status.textContent = e.message;
    reportError(e);
  } finally {
    const b = $('#btnApplyStructSql');
    if (b) b.disabled = false;
  }
}

async function dropCurrentTable() {
  const table = state.table;
  if (!table) return;
  const obj = state.objects.find((o) => o.name === table);
  const isView = obj && obj.type === 'view';
  const ok = await askConfirm({
    kicker: '删除对象',
    title: `删除${isView ? '视图' : '数据表'}`,
    desc: `确定删除 “${esc(table)}” 吗？其中的数据会一并删除，删除后可以通过“操作记录”回滚。`,
    okText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await call(ipc.dropTable(table));
    toast(`已删除 ${table}`);
    state.table = null;
    state.selection.clear();
    updateSelectionUI();
    await afterMutation();
  } catch (e) {
    reportError(e);
  }
}

/* ================= SQL 控制台 ================= */
async function execSqlText(text, statusEl) {
  const status = statusEl || $('#sqlStatus');
  status.className = 'sql-status';
  status.textContent = '执行中…';
  const t0 = performance.now();
  const res = await call(ipc.runSQL(text));
  const ms = Math.round(performance.now() - t0);
  renderSqlResult(res);
  const extra = res.statements > 1 ? `执行 ${res.statements} 条语句 · ` : '';
  if (res.type === 'query') {
    const changed = res.changes ? ` · 影响 ${fmt(res.changes)} 行` : '';
    status.className = 'sql-status ok';
    status.textContent = `${extra}返回 ${fmt(res.rows.length)} 行${changed} · ${ms} ms`;
  } else {
    status.className = 'sql-status ok';
    status.textContent = `${extra}影响 ${fmt(res.changes || 0)} 行 · ${ms} ms`;
  }
  return res;
}

async function runSQL() {
  const sql = $('#sqlInput').value.trim();
  if (!sql) return;
  const status = $('#sqlStatus');
  try {
    await execSqlText(sql, status);
    await afterMutation();
  } catch (e) {
    status.className = 'sql-status err';
    status.textContent = e.message;
    toast(e.message, 'err');
  }
}

/* ================= SQL 自动补全 ================= */
const SQL_KEYWORDS = (
  'SELECT FROM WHERE INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE INDEX VIEW TRIGGER ' +
  'DROP ALTER ADD COLUMN RENAME TO AS ON JOIN INNER LEFT RIGHT OUTER FULL CROSS GROUP BY ' +
  'ORDER HAVING LIMIT OFFSET BETWEEN IN LIKE GLOB IS NULL NOT AND OR DISTINCT ALL UNION ' +
  'INTERSECT EXCEPT CASE WHEN THEN ELSE END PRIMARY KEY FOREIGN REFERENCES UNIQUE CHECK ' +
  'DEFAULT AUTOINCREMENT INTEGER TEXT REAL BLOB NUMERIC VARCHAR INT FLOAT DOUBLE BOOLEAN ' +
  'DATE DATETIME TIME BEGIN COMMIT ROLLBACK TRANSACTION SAVEPOINT RELEASE WITH RECURSIVE ' +
  'IF EXISTS REPLACE ASC DESC COLLATE CAST USING NATURAL ESCAPE MATCH PRAGMA EXPLAIN ' +
  'ANALYZE ATTACH DETACH VACUUM REINDEX'
).split(/\s+/);
const SQL_KEYWORD_SET = new Set(SQL_KEYWORDS);

/** SQL 语法高亮（渲染到 textarea 背后的 <pre>，与 JSON 代码视图同模式） */
function highlightSql(raw) {
  const re =
    /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`)|(\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|([A-Za-z_][A-Za-z0-9_$]*)|([(),.;*=<>!+\-/%|~]+)/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(raw))) {
    out += esc(raw.slice(last, m.index));
    if (m[1] !== undefined) out += `<span class="syn-comment">${esc(m[1])}</span>`;
    else if (m[2] !== undefined) out += `<span class="syn-str">${esc(m[2])}</span>`;
    else if (m[3] !== undefined) out += `<span class="syn-num">${m[3]}</span>`;
    else if (m[4] !== undefined) {
      out += SQL_KEYWORD_SET.has(m[4].toUpperCase())
        ? `<span class="syn-kw">${esc(m[4])}</span>`
        : esc(m[4]);
    } else if (m[5] !== undefined) out += `<span class="syn-punc">${esc(m[5])}</span>`;
    last = re.lastIndex;
  }
  out += esc(raw.slice(last));
  return out;
}

function updateSqlHighlight() {
  const ta = $('#sqlInput');
  const pre = $('#sqlPre');
  if (!ta || !pre) return;
  const v = ta.value;
  pre.innerHTML = highlightSql(v) + (v === '' || v.endsWith('\n') ? '\n' : '');
  pre.scrollTop = ta.scrollTop;
  pre.scrollLeft = ta.scrollLeft;
}

let sqlColCache = Object.create(null); // 表名 -> 列名数组
const sqlSuggest = { open: false, items: [], active: 0, replaceStart: 0, replaceEnd: 0 };

function warmSqlColCache() {
  (state.objects || []).forEach((o) => {
    if (sqlColCache[o.name]) return;
    sqlColCache[o.name] = null; // 占位，避免重复请求
    ipc.tableInfo(o.name)
      .then((res) => {
        if (res && res.ok && res.data && res.data.columns) {
          sqlColCache[o.name] = res.data.columns.map((c) => c.name).filter(Boolean);
        } else {
          sqlColCache[o.name] = [];
        }
        if (sqlSuggest.open) updateSqlSuggest();
      })
      .catch(() => {
        sqlColCache[o.name] = [];
      });
  });
}

// 镜像法计算 textarea 光标在视口中的坐标
function caretCoords(ta) {
  const cs = getComputedStyle(ta);
  const div = document.createElement('div');
  const props = [
    'boxSizing', 'width', 'height', 'overflowX', 'overflowY',
    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderStyle',
    'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch', 'fontSize', 'fontSizeAdjust',
    'lineHeight', 'fontFamily', 'textAlign', 'textTransform', 'textIndent',
    'textDecoration', 'letterSpacing', 'wordSpacing', 'tabSize',
  ];
  props.forEach((p) => { div.style[p] = cs[p]; });
  div.style.position = 'absolute';
  div.style.visibility = 'hidden';
  div.style.whiteSpace = 'pre-wrap';
  div.style.wordWrap = 'break-word';
  div.style.overflowWrap = 'break-word';
  div.style.top = '0';
  div.style.left = '-9999px';
  div.style.width = ta.clientWidth + 'px';
  div.style.height = 'auto';
  div.style.overflow = 'hidden';
  div.textContent = ta.value.substring(0, ta.selectionStart);
  const span = document.createElement('span');
  span.textContent = ta.value.substring(ta.selectionStart) || '.';
  div.appendChild(span);
  document.body.appendChild(div);
  const r = ta.getBoundingClientRect();
  const coords = {
    top: span.offsetTop + parseInt(cs.borderTopWidth, 10) + parseInt(cs.paddingTop, 10),
    left: span.offsetLeft + parseInt(cs.borderLeftWidth, 10) + parseInt(cs.paddingLeft, 10),
    height: parseInt(cs.lineHeight, 10) || 20,
  };
  document.body.removeChild(div);
  return {
    top: r.top + coords.top - ta.scrollTop,
    left: r.left + coords.left - ta.scrollLeft,
    height: coords.height,
  };
}

function sqlTokenAt(ta) {
  const v = ta.value;
  const pos = ta.selectionStart;
  let start = pos;
  while (start > 0 && /[\w.]/.test(v[start - 1])) start--;
  const seg = v.slice(start, pos);
  const lastDot = seg.lastIndexOf('.');
  let tablePrefix = null;
  let partial = seg;
  let colStart = start;
  if (lastDot >= 0) {
    tablePrefix = seg.slice(0, lastDot);
    partial = seg.slice(lastDot + 1);
    colStart = start + lastDot + 1;
  }
  return { start, end: pos, colStart, partial, tablePrefix };
}

function sqlCandidates(partial, tablePrefix) {
  const p = partial.toLowerCase();
  const items = [];
  const push = (label, kind) => {
    if (!items.some((i) => i.label === label)) items.push({ label, kind });
  };
  if (tablePrefix) {
    (sqlColCache[tablePrefix] || []).filter((c) => c.toLowerCase().startsWith(p)).forEach((c) => push(c, 'column'));
    return items;
  }
  SQL_KEYWORDS.filter((k) => k.toLowerCase().startsWith(p)).forEach((k) => push(k, 'keyword'));
  (state.objects || []).forEach((o) => {
    if (o.name.toLowerCase().startsWith(p)) push(o.name, o.type === 'view' ? 'view' : 'table');
  });
  for (const t in sqlColCache) {
    (sqlColCache[t] || []).filter((c) => c.toLowerCase().startsWith(p)).forEach((c) => push(c, 'column'));
  }
  return items.slice(0, 50);
}

const SQL_KIND_LABEL = { keyword: '关键字', table: '表', view: '视图', column: '列' };

function renderSqlSuggest(items) {
  const el = $('#sqlSuggest');
  if (!items.length) { hideSqlSuggest(); return; }
  sqlSuggest.items = items;
  if (sqlSuggest.active >= items.length) sqlSuggest.active = 0;
  el.innerHTML = items
    .map(
      (it, i) =>
        `<div class="sg-item${i === sqlSuggest.active ? ' active' : ''}" data-i="${i}">` +
        `<span class="sg-kind kind-${it.kind}">${SQL_KIND_LABEL[it.kind] || it.kind}</span>` +
        `<span class="sg-label">${esc(it.label)}</span></div>`
    )
    .join('');
  el.classList.remove('hidden');
  sqlSuggest.open = true;
  positionSqlSuggest();
  const active = el.querySelector('.sg-item.active');
  if (active) active.scrollIntoView({ block: 'nearest' });
}

function positionSqlSuggest() {
  const el = $('#sqlSuggest');
  const ta = $('#sqlInput');
  if (!el || !ta) return;
  const c = caretCoords(ta);
  const rect = el.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const w = Math.max(rect.width, 220);
  const h = Math.max(rect.height, 40);
  let left = c.left;
  if (left + w > vw - 8) left = Math.max(8, vw - w - 8);
  if (left < 8) left = 8;
  let top = c.top + c.height + 4;
  if (top + h > vh - 8) {
    const above = c.top - h - 4;
    if (above > 8) top = above;
  }
  el.style.left = left + 'px';
  el.style.top = top + 'px';
}

function hideSqlSuggest() {
  sqlSuggest.open = false;
  const el = $('#sqlSuggest');
  if (el) el.classList.add('hidden');
}

function applySqlSuggest(i) {
  const it = sqlSuggest.items[i];
  if (!it) return;
  const ta = $('#sqlInput');
  const { replaceStart, replaceEnd } = sqlSuggest;
  const v = ta.value;
  ta.value = v.slice(0, replaceStart) + it.label + v.slice(replaceEnd);
  const pos = replaceStart + it.label.length;
  ta.setSelectionRange(pos, pos);
  ta.focus();
  updateSqlHighlight();
  hideSqlSuggest();
}

function moveSqlSuggest(delta) {
  const n = sqlSuggest.items.length;
  if (!n) return;
  sqlSuggest.active = Math.min(n - 1, Math.max(0, sqlSuggest.active + delta));
  renderSqlSuggest(sqlSuggest.items);
}

function updateSqlSuggest() {
  const ta = $('#sqlInput');
  if (!ta) return;
  const tk = sqlTokenAt(ta);
  if (!tk.partial && !tk.tablePrefix) {
    hideSqlSuggest();
    return;
  }
  const items = sqlCandidates(tk.partial, tk.tablePrefix);
  sqlSuggest.replaceStart = tk.tablePrefix ? tk.colStart : tk.start;
  sqlSuggest.replaceEnd = tk.end;
  renderSqlSuggest(items);
}

function renderSqlResult(res) {
  const head = $('#sqlHead');
  const body = $('#sqlBody');
  const empty = $('#sqlEmpty');

  if (!res.rows.length) {
    head.innerHTML = '';
    body.innerHTML = '';
    empty.classList.remove('hidden');
    empty.textContent = res.type === 'query' ? '查询没有返回任何行' : '语句已执行，没有返回结果';
    return;
  }
  empty.classList.add('hidden');
  head.innerHTML = `<tr><th class="idx">#</th>${res.columns.map((c) => `<th><span class="th-name">${esc(c)}</span></th>`).join('')}</tr>`;
  body.innerHTML = res.rows
    .map(
      (row, i) =>
        `<tr><td class="idx">${i + 1}</td>${res.columns.map((c) => cellHtml(row[c])).join('')}</tr>`
    )
    .join('');
}

/* ================= 变更后统一刷新 ================= */
async function afterMutation() {
  await loadObjects();
  if (state.table && !state.objects.some((o) => o.name === state.table)) {
    state.table = null;
    state.data = null;
    state.selection.clear();
  }
  let picked = false;
  if (!state.table) {
    const first = state.objects.find((o) => o.type === 'table') || state.objects[0];
    if (first) {
      selectTable(first.name);
      picked = true;
    } else {
      renderNoTables();
    }
  }
  if (!picked && state.table) {
    state.selection.clear();
    updateSelectionUI();
    state.structLoadedFor = null;
    await loadRows();
    if (state.tab === 'structure') loadStructure();
  }
  await refreshHistory();
}

/* ================= 导出 ================= */
function hideExportMenu() {
  $('#exportMenu').classList.add('hidden');
}

$('#btnExport').addEventListener('click', (e) => {
  e.stopPropagation();
  updateSelectionUI();
  $('#exportMenu').classList.toggle('hidden');
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.menu-wrap')) hideExportMenu();
});

document.querySelectorAll('#exportMenu [data-export]').forEach((btn) => {
  btn.addEventListener('click', () => {
    hideExportMenu();
    doExport(btn.dataset.export);
  });
});

function selectedKeys() {
  const data = state.data;
  if (!data) return [];
  const keys = [];
  for (const row of data.rows) {
    const k = rowKeyOf(row, data);
    if (k && state.selection.has(k)) keys.push(apiKeyOf(row, data));
  }
  return keys;
}

async function doExport(format) {
  if (!state.table) return;
  const keys = selectedKeys();
  try {
    const res = await call(ipc.exportData({ table: state.table, format, keys }));
    if (res && res.saved) toast('已导出到 ' + res.file);
  } catch (e) {
    reportError(e);
  }
}

/* ================= 操作记录 ================= */
async function refreshHistory() {
  if (state.mode !== 'db' || !state.file) {
    state.history = [];
    updateHistBadge();
    return;
  }
  try {
    state.history = await call(ipc.history());
  } catch (_) {
    state.history = [];
  }
  updateHistBadge();
  if (!$('#historyDrawer').classList.contains('hidden')) renderHistoryList();
}

function updateHistBadge() {
  const n = state.history.length;
  const badge = $('#histBadge');
  badge.textContent = n;
  badge.classList.toggle('hidden', n === 0);
}

function fmtTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  const time = d.toLocaleTimeString('zh-CN', { hour12: false });
  return d.toDateString() === now.toDateString() ? time : `${d.toLocaleDateString('zh-CN')} ${time}`;
}

function renderHistoryList() {
  const list = state.history;
  if (!list.length) {
    $('#historyList').innerHTML = '<div class="hist-empty">还没有操作记录</div>';
    return;
  }
  $('#historyList').innerHTML = list
    .map((h) => {
      const icon =
        h.kind === 'delete' ? 'i-trash' : h.kind === 'drop' ? 'i-trash' : h.kind === 'sql' ? 'i-code' : h.kind === 'insert' ? 'i-plus' : 'i-pencil';
      const cls = h.kind === 'delete' ? ' del' : h.kind === 'drop' ? ' drop' : '';
      return `<div class="hist-item">
        <div class="hist-icon${cls}"><svg viewBox="0 0 24 24"><use href="#${icon}"/></svg></div>
        <div class="hist-main">
          <div class="hist-title" title="${esc(h.title)}">${esc(h.title)}</div>
          ${h.detail ? `<div class="hist-detail" title="${esc(h.detail)}">${esc(h.detail)}</div>` : ''}
          <div class="hist-time">${esc(fmtTime(h.time))}</div>
        </div>
        <button class="btn sm hist-undo" data-undo="${h.id}" ${h.undoable ? '' : 'disabled'}>回滚</button>
      </div>`;
    })
    .join('');
}

function openHistory() {
  $('#historyDrawer').classList.remove('hidden');
  $('#drawerBackdrop').classList.remove('hidden');
  renderHistoryList();
  refreshHistory();
}

function closeHistory() {
  $('#historyDrawer').classList.add('hidden');
  $('#drawerBackdrop').classList.add('hidden');
}

async function undoEntry(id) {
  const idx = state.history.findIndex((h) => h.id === id);
  if (idx < 0) return;
  const n = idx + 1;
  const ok = await askConfirm({
    kicker: '操作记录',
    title: '回滚操作',
    desc: `将回滚 “${esc(state.history[idx].title)}”，并同时撤销它之后的 ${n - 1} 条操作。`,
    okText: '回滚',
    danger: true,
  });
  if (!ok) return;
  try {
    const list = await call(ipc.undo(id));
    state.history = list;
    updateHistBadge();
    renderHistoryList();
    toast('已回滚');
    await afterMutation();
  } catch (e) {
    reportError(e);
  }
}

$('#btnHistory').addEventListener('click', openHistory);
$('#histClose').addEventListener('click', closeHistory);
$('#drawerBackdrop').addEventListener('click', closeHistory);

$('#historyList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-undo]');
  if (btn && !btn.disabled) undoEntry(Number(btn.dataset.undo));
});

$('#histClear').addEventListener('click', async () => {
  if (!state.history.length) {
    toast('没有可清空的记录', 'info');
    return;
  }
  const ok = await askConfirm({
    kicker: '操作记录',
    title: '清空操作记录',
    desc: '清空后将无法再回滚这些操作，但不会影响数据库里的现有数据。',
    okText: '清空',
    danger: true,
  });
  if (!ok) return;
  try {
    state.history = await call(ipc.clearHistory());
    updateHistBadge();
    renderHistoryList();
    toast('已清空操作记录');
  } catch (e) {
    reportError(e);
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#historyDrawer').classList.contains('hidden') && modalRoot.classList.contains('hidden')) {
    closeHistory();
  }
});

/* ================= 标签页 ================= */
function switchTab(tab) {
  state.tab = tab;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('active', p.id === 'pane-' + tab));
  if (tab === 'structure' && state.table && state.structLoadedFor !== state.table) loadStructure();
  if (tab === 'sql' && state.table && !$('#sqlInput').value.trim()) {
    $('#sqlInput').value = `SELECT * FROM "${state.table.replace(/"/g, '""')}" LIMIT 100;`;
  }
  if (tab === 'sql') updateSqlHighlight();
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

/* ================= JSON 工作区 ================= */
const JSON_TYPES = {
  string: '字符串',
  number: '数字',
  boolean: '布尔',
  null: 'null',
  object: '对象',
  array: '数组',
};

function jsonTypeOf(v) {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'object') return 'object';
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'number') return 'number';
  return 'string';
}

function jsonPath(path) {
  return JSON.stringify(path);
}

function getAtPath(path) {
  let cur = state.json.data;
  for (const k of path) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[k];
  }
  return cur;
}

function setAtPath(path, value) {
  if (!path.length) {
    state.json.data = value;
    return;
  }
  const parent = getAtPath(path.slice(0, -1));
  parent[path[path.length - 1]] = value;
}

function defaultOpenPaths(root) {
  const open = new Set(['[]']);
  if (root && typeof root === 'object') {
    const entries = Array.isArray(root) ? root.map((v, i) => [i, v]) : Object.entries(root);
    for (const [k, v] of entries) {
      if (v && typeof v === 'object') open.add(jsonPath([Array.isArray(root) ? Number(k) : k]));
    }
  }
  return open;
}

async function guardJsonDirty() {
  if (state.mode !== 'json' || !state.json || !state.json.dirty) return true;
  return askConfirm({
    kicker: 'JSON 文件',
    title: '有未保存的修改',
    desc: '当前 JSON 文件还有未保存的修改，继续打开其他文件将丢失这些修改。',
    okText: '放弃修改并继续',
    danger: true,
  });
}

async function openJsonPath(file, skipGuard = false) {
  if (!skipGuard && !(await guardJsonDirty())) return;
  try {
    const res = await call(ipc.jsonOpenPath(file));
    if (res) loadJsonDoc(res);
  } catch (e) {
    reportError(e);
  }
}

function loadJsonDoc({ file, fileName, content }) {
  let data;
  try {
    data = content.trim() ? JSON.parse(content) : {};
  } catch (e) {
    toast('JSON 解析失败：' + e.message, 'err');
    return;
  }

  state.mode = 'json';
  state.json = {
    file,
    fileName,
    data,
    dirty: false,
    view: 'tree',
    indent: 2,
    codeDraft: null,
    codeValid: true,
    open: defaultOpenPaths(data),
    more: new Set(),
    current: null,
  };

  $('#emptyState').classList.add('hidden');
  $('#mainState').classList.add('hidden');
  $('#jsonState').classList.remove('hidden');
  $('#objLabel').classList.add('hidden');
  $('#objList').classList.add('hidden');
  $('#jsonKeysLabel').classList.remove('hidden');
  $('#jsonKeyList').classList.remove('hidden');
  $('#objSearch').disabled = true;
  $('#objSearch').placeholder = 'JSON 模式暂不支持搜索';
  $('#sideFoot').innerHTML = `<svg viewBox="0 0 24 24"><use href="#i-brace"/></svg><span title="${esc(file)}">${esc(file)}</span>`;

  updateJsonHeader();
  setJsonView('tree');
  renderJsonAll();
  toast('已打开 ' + fileName);
}

function updateJsonHeader() {
  const j = state.json;
  if (!j) return;
  $('#jsonTitle').textContent = j.fileName || '未命名';
  $('#jsonTitle').title = j.file || '';
  const root = j.data;
  let summary;
  if (Array.isArray(root)) summary = `数组 · ${fmt(root.length)} 项`;
  else if (root && typeof root === 'object') summary = `对象 · ${fmt(Object.keys(root).length)} 个键`;
  else summary = `基础类型 · ${JSON_TYPES[jsonTypeOf(root)]}`;
  $('#jsonSub').textContent = j.file ? `${summary} · ${j.file}` : summary;
  $('#jsonDirty').classList.toggle('hidden', !j.dirty);
  $('#dbChip').classList.remove('hidden');
  $('#dbChipName').textContent = j.fileName || 'JSON';
  $('#dbChip').title = j.file || '';
}

function markJsonDirty() {
  if (!state.json) return;
  state.json.dirty = true;
  updateJsonHeader();
}

function renderJsonAll() {
  if (!state.json) return;
  // 可视化发生变更后，代码视图重新从数据生成
  state.json.codeDraft = null;
  state.json.codeValid = true;
  renderJsonTree();
  renderJsonKeys();
  updateJsonHeader();
  if (state.json.view === 'code') renderJsonCode();
}

function renderJsonKeys() {
  const root = state.json.data;
  let entries = [];
  if (Array.isArray(root)) entries = root.map((v, i) => [i, v]);
  else if (root && typeof root === 'object') entries = Object.entries(root);

  $('#jsonKeyCount').textContent = entries.length;
  if (!entries.length) {
    $('#jsonKeyList').innerHTML = '<div class="obj empty-tip">没有顶层节点</div>';
    return;
  }
  $('#jsonKeyList').innerHTML = entries
    .slice(0, 500)
    .map(([k, v]) => {
      const path = [Array.isArray(root) ? Number(k) : k];
      const t = jsonTypeOf(v);
      return `<div class="obj" data-jsonpath="${esc(jsonPath(path))}" title="${esc(String(k))}">
        <svg viewBox="0 0 24 24"><use href="#${t === 'object' || t === 'array' ? 'i-brace' : 'i-key'}"/></svg>
        <span class="name">${esc(String(k))}</span>
        <span class="badge">${JSON_TYPES[t]}</span>
      </div>`;
    })
    .join('');
}

function jsonPrimitiveHtml(v) {
  if (v === null || v === undefined) return '<span class="j-null">null</span>';
  if (typeof v === 'string') return `<span class="j-string">"${esc(v)}"</span>`;
  if (typeof v === 'number') return `<span class="j-number">${esc(String(v))}</span>`;
  if (typeof v === 'boolean') return `<span class="j-bool">${v}</span>`;
  return `<span class="j-string">${esc(String(v))}</span>`;
}

function renderJsonTree() {
  const j = state.json;
  if (!j) return;
  const out = [];
  walkJson(j.data, [], 0, out);
  $('#jsonTree').innerHTML = out.join('') || '<div class="j-more">没有内容</div>';
}

function walkJson(value, path, depth, out) {
  const key = jsonPath(path);
  const isRoot = path.length === 0;
  const isArr = Array.isArray(value);
  const isObj = value && typeof value === 'object' && !isArr;
  const isContainer = isArr || isObj;
  const size = isContainer ? (isArr ? value.length : Object.keys(value).length) : 0;
  const open = state.json.open.has(key);
  const indent = depth * 16;
  const current = state.json.current === key;

  out.push(
    `<div class="j-row${current ? ' j-current' : ''}" data-path="${esc(key)}" style="padding-left:${indent}px">`
  );
  if (isContainer && size > 0) {
    out.push(
      `<button class="j-toggle${open ? ' open' : ''}" data-act="toggle" data-path="${esc(key)}" title="${open ? '收起' : '展开'}"><svg viewBox="0 0 24 24"><use href="#i-chevron"/></svg></button>`
    );
  } else {
    out.push('<span class="j-spacer"></span>');
  }

  if (isRoot) {
    out.push(`<span class="j-key">根节点</span><span class="j-colon">:</span>`);
  } else if (isArr) {
    out.push(`<span class="j-index">${esc(String(path[path.length - 1]))}</span><span class="j-colon">:</span>`);
  } else {
    out.push(`<span class="j-key">${esc(String(path[path.length - 1]))}</span><span class="j-colon">:</span>`);
  }

  if (isContainer) {
    out.push(
      `<span class="j-brace">${isArr ? '[' : '{'}</span><span class="j-count">${fmt(size)} ${isArr ? '项' : '键'}</span><span class="j-brace">${isArr ? ']' : '}'}</span>`
    );
    if (!open && size) out.push('<span class="j-colon" style="margin-left:2px">…</span>');
  } else {
    out.push(jsonPrimitiveHtml(value));
  }

  // 行内操作
  const actions = [];
  if (isContainer) {
    actions.push(
      `<button data-act="add" data-path="${esc(key)}" title="添加${isArr ? '元素' : '键值'}"><svg viewBox="0 0 24 24"><use href="#i-plus"/></svg></button>`
    );
  }
  if (!isRoot || !isContainer) {
    actions.push(
      `<button data-act="edit" data-path="${esc(key)}" title="${isContainer ? '重命名键' : '编辑值'}"><svg viewBox="0 0 24 24"><use href="#i-pencil"/></svg></button>`
    );
  }
  if (!isRoot) {
    actions.push(
      `<button data-act="delete" data-path="${esc(key)}" title="删除"><svg viewBox="0 0 24 24"><use href="#i-trash"/></svg></button>`
    );
  }
  if (actions.length) out.push(`<span class="j-actions">${actions.join('')}</span>`);
  out.push('</div>');

  if (isContainer && open) {
    const entries = isArr ? value.map((v, i) => [i, v]) : Object.entries(value);
    const limit = state.json.more.has(key) ? entries.length : 100;
    for (const [k, v] of entries.slice(0, limit)) {
      const child = path.concat([isArr ? Number(k) : k]);
      walkJson(v, child, depth + 1, out);
    }
    if (entries.length > limit) {
      out.push(
        `<div class="j-more" data-more="${esc(key)}">显示剩余 ${fmt(entries.length - limit)} 项…</div>`
      );
    }
  }
}

function openJsonValueForm({ title, kicker, keyName = '', showKey = false, value, isAdd = false, onSave }) {
  const type0 = isAdd ? 'string' : jsonTypeOf(value);
  const body = `
    <div class="field">
      <div class="field-label">类型</div>
      <div class="seg" id="jvType">
        ${Object.keys(JSON_TYPES)
          .map((t) => `<button data-type="${t}" class="${t === type0 ? 'active' : ''}">${JSON_TYPES[t]}</button>`)
          .join('')}
      </div>
    </div>
    ${
      showKey
        ? `<div class="field"><div class="field-label">键名</div><input class="field-input" id="jvKey" value="${esc(keyName)}" spellcheck="false" /></div>`
        : ''
    }
    <div class="field" id="jvValueField">
      <div class="field-label">值</div>
      <textarea class="field-area" id="jvValue" spellcheck="false"></textarea>
    </div>
    <div class="field hidden" id="jvBoolField">
      <div class="field-label">布尔值</div>
      <div class="seg" id="jvBool">
        <button data-b="true" class="active">true</button>
        <button data-b="false">false</button>
      </div>
    </div>`;

  openModal({
    kicker,
    title,
    body,
    foot: `<button class="btn" id="mCancel">取消</button><button class="btn primary" id="mSave">${isAdd ? '添加' : '保存'}</button>`,
  });

  let type = type0;
  let boolVal = value === true;
  const valEl = $('#jvValue');
  if (value !== undefined && value !== null && typeof value !== 'object') valEl.value = String(value);

  const refresh = () => {
    $('#jvValueField').classList.toggle('hidden', ['boolean', 'null', 'object', 'array'].includes(type));
    $('#jvBoolField').classList.toggle('hidden', type !== 'boolean');
  };
  document.querySelectorAll('#jvType button').forEach((b) => {
    b.addEventListener('click', () => {
      type = b.dataset.type;
      document.querySelectorAll('#jvType button').forEach((x) => x.classList.toggle('active', x === b));
      refresh();
      if (type !== 'boolean' && type !== 'null') valEl.focus();
    });
  });
  if (typeof value === 'boolean') {
    document.querySelectorAll('#jvBool button').forEach((b) => b.classList.toggle('active', (b.dataset.b === 'true') === value));
  }
  document.querySelectorAll('#jvBool button').forEach((b) => {
    b.addEventListener('click', () => {
      boolVal = b.dataset.b === 'true';
      document.querySelectorAll('#jvBool button').forEach((x) => x.classList.toggle('active', x === b));
    });
  });
  refresh();

  $('#mCancel').addEventListener('click', closeModal);
  $('#mSave').addEventListener('click', () => {
    try {
      let out;
      if (type === 'null') out = null;
      else if (type === 'object') out = {};
      else if (type === 'array') out = [];
      else if (type === 'number') {
        const raw = valEl.value.trim();
        if (!raw) throw new Error('请输入数字');
        const n = Number(raw);
        if (!Number.isFinite(n)) throw new Error('不是有效的数字');
        out = n;
      } else if (type === 'boolean') {
        out = boolVal;
      } else {
        out = valEl.value;
      }
      let key = null;
      if (showKey) {
        key = $('#jvKey').value.trim();
        if (!key) throw new Error('键名不能为空');
      }
      onSave(out, key);
      closeModal();
    } catch (e) {
      toast(e.message, 'err');
    }
  });
  valEl.focus();
}

function addJsonNode(path) {
  const parent = getAtPath(path);
  if (!parent || typeof parent !== 'object') {
    toast('该节点不是对象或数组', 'info');
    return;
  }
  const isArr = Array.isArray(parent);
  openJsonValueForm({
    kicker: 'JSON 节点',
    title: isArr ? '添加数组元素' : '添加键值',
    isAdd: true,
    showKey: !isArr,
    onSave: (val, key) => {
      if (isArr) {
        parent.push(val);
      } else {
        if (Object.prototype.hasOwnProperty.call(parent, key)) throw new Error('键名已存在');
        parent[key] = val;
      }
      state.json.open.add(jsonPath(path));
      markJsonDirty();
      renderJsonAll();
    },
  });
}

function openRenameKey(path) {
  const oldKey = path[path.length - 1];
  const parent = getAtPath(path.slice(0, -1));
  openModal({
    kicker: 'JSON 键',
    title: '重命名键',
    body: `<div class="field"><div class="field-label">键名<span class="mono">${esc(String(oldKey))}</span></div><input class="field-input" id="jvKey" value="${esc(String(oldKey))}" spellcheck="false" /></div>`,
    foot: `<button class="btn" id="mCancel">取消</button><button class="btn primary" id="mSave">保存</button>`,
  });
  const input = $('#jvKey');
  input.focus();
  input.select();
  $('#mCancel').addEventListener('click', closeModal);
  $('#mSave').addEventListener('click', () => {
    const nk = input.value.trim();
    if (!nk) {
      toast('键名不能为空', 'err');
      return;
    }
    if (nk === String(oldKey)) {
      closeModal();
      return;
    }
    if (Object.prototype.hasOwnProperty.call(parent, nk)) {
      toast('键名已存在', 'err');
      return;
    }
    const rebuilt = {};
    for (const [k, v] of Object.entries(parent)) rebuilt[k === String(oldKey) ? nk : k] = v;
    setAtPath(path.slice(0, -1), rebuilt);
    closeModal();
    markJsonDirty();
    renderJsonAll();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#mSave').click();
  });
}

function editJsonNode(path) {
  const val = getAtPath(path);
  const parent = path.length ? getAtPath(path.slice(0, -1)) : null;
  if (val && typeof val === 'object') {
    if (parent && !Array.isArray(parent)) openRenameKey(path);
    else toast('容器节点请展开后编辑子项', 'info');
    return;
  }
  const parentIsObject = !!parent && !Array.isArray(parent);
  const oldKey = parentIsObject ? String(path[path.length - 1]) : '';
  openJsonValueForm({
    kicker: 'JSON 节点',
    title: '编辑键值',
    value: val,
    showKey: parentIsObject,
    keyName: oldKey,
    onSave: (nv, nk) => {
      if (parentIsObject && nk !== oldKey) {
        if (Object.prototype.hasOwnProperty.call(parent, nk)) throw new Error('键名已存在');
        const rebuilt = {};
        for (const [k, v] of Object.entries(parent)) {
          rebuilt[k === oldKey ? nk : k] = k === oldKey ? nv : v;
        }
        setAtPath(path.slice(0, -1), rebuilt);
      } else {
        setAtPath(path, nv);
      }
      markJsonDirty();
      renderJsonAll();
    },
  });
}

async function deleteJsonNode(path) {
  const parent = path.length ? getAtPath(path.slice(0, -1)) : null;
  if (!parent) return;
  const k = path[path.length - 1];
  const isArr = Array.isArray(parent);
  const label = isArr ? `第 ${Number(k) + 1} 项` : `“${esc(String(k))}”`;
  const ok = await askConfirm({
    kicker: 'JSON 节点',
    title: '删除节点',
    desc: `确定删除 ${label} 及其内容吗？`,
    okText: '删除',
    danger: true,
  });
  if (!ok) return;
  if (isArr) parent.splice(Number(k), 1);
  else delete parent[k];
  markJsonDirty();
  renderJsonAll();
}

/* ---------- JSON 代码视图 ---------- */
function highlightJson(raw) {
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+\-]?\d+)?)|([{}\[\],:])/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(raw))) {
    out += esc(raw.slice(last, m.index));
    if (m[1] !== undefined) {
      out += `<span class="${m[2] ? 'syn-key' : 'syn-str'}">${esc(m[1])}</span>`;
      if (m[2]) out += `<span class="syn-punc">${esc(m[2])}</span>`;
    } else if (m[3] !== undefined) {
      out += `<span class="${m[3] === 'null' ? 'syn-null' : 'syn-bool'}">${m[3]}</span>`;
    } else if (m[4] !== undefined) {
      out += `<span class="syn-num">${m[4]}</span>`;
    } else if (m[5] !== undefined) {
      out += `<span class="syn-punc">${esc(m[5])}</span>`;
    }
    last = re.lastIndex;
  }
  out += esc(raw.slice(last));
  return out;
}

function jsonText(indent) {
  const text = JSON.stringify(state.json.data, null, indent === 0 ? 0 : 2);
  return text === undefined ? 'null' : text;
}

function syncCodeScroll() {
  const ta = $('#jsonEditor');
  const pre = $('#jsonPre');
  pre.scrollTop = ta.scrollTop;
  pre.scrollLeft = ta.scrollLeft;
}

function currentCode() {
  return state.json.codeDraft != null ? state.json.codeDraft : jsonText(state.json.indent);
}

function renderJsonCode() {
  const code = currentCode();
  const ta = $('#jsonEditor');
  if (ta.value !== code) ta.value = code;
  $('#jsonPre').innerHTML = highlightJson(code);
  syncCodeScroll();
}

function setCodeStatus(text, kind = '') {
  const el = $('#jsonCodeStatus');
  el.className = 'code-status' + (kind ? ' ' + kind : '');
  el.textContent = text;
}

let codeCheckTimer = null;

function onCodeInput() {
  if (!state.json) return;
  const code = $('#jsonEditor').value;
  state.json.codeDraft = code;
  $('#jsonPre').innerHTML = highlightJson(code);
  syncCodeScroll();
  markJsonDirty();
  clearTimeout(codeCheckTimer);
  codeCheckTimer = setTimeout(() => {
    if (!state.json) return;
    try {
      const parsed = JSON.parse(code);
      state.json.data = parsed;
      state.json.codeValid = true;
      setCodeStatus('已同步到可视化', 'ok');
      renderJsonKeys();
      updateJsonHeader();
    } catch (e) {
      state.json.codeValid = false;
      setCodeStatus('语法错误：' + e.message, 'err');
    }
  }, 200);
}

function setJsonView(view) {
  if (!state.json) return;
  if (view === 'tree' && state.json.codeDraft != null && state.json.codeValid === false) {
    toast('请先修复代码视图中的 JSON 语法错误', 'err');
    return;
  }
  state.json.view = view;
  document.querySelectorAll('#jsonViewSeg button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $('#jsonTreeView').classList.toggle('hidden', view !== 'tree');
  $('#jsonCodeView').classList.toggle('hidden', view !== 'code');
  if (view === 'code') {
    renderJsonCode();
    setCodeStatus(state.json.codeValid === false ? '语法错误' : '可直接编辑', state.json.codeValid === false ? 'err' : '');
    $('#jsonEditor').focus();
  } else {
    renderJsonTree();
    renderJsonKeys();
    updateJsonHeader();
  }
}

function transformJsonCode(indent) {
  if (!state.json) return;
  const code = $('#jsonEditor').value;
  let parsed;
  try {
    parsed = JSON.parse(code);
  } catch (e) {
    setCodeStatus('语法错误：' + e.message, 'err');
    toast('JSON 语法错误：' + e.message, 'err');
    return;
  }
  const next = JSON.stringify(parsed, null, indent);
  state.json.data = parsed;
  state.json.codeDraft = next;
  state.json.codeValid = true;
  $('#jsonEditor').value = next;
  $('#jsonPre').innerHTML = highlightJson(next);
  syncCodeScroll();
  markJsonDirty();
  renderJsonKeys();
  updateJsonHeader();
  setCodeStatus(indent === 0 ? '已压缩' : '已格式化', 'ok');
}

function formatJsonCode() {
  transformJsonCode(2);
}

function minifyJsonCode() {
  transformJsonCode(0);
}

async function saveJson(forceSaveAs = false) {
  const j = state.json;
  if (!j) return;
  if (j.codeDraft != null) {
    try {
      j.data = JSON.parse(j.codeDraft);
      j.codeValid = true;
    } catch (e) {
      j.codeValid = false;
      setJsonView('code');
      setCodeStatus('语法错误：' + e.message, 'err');
      toast('代码视图中存在语法错误，无法保存', 'err');
      return;
    }
  }
  const content = jsonText(2) + '\n';
  try {
    if (forceSaveAs || !j.file) {
      const res = await call(ipc.jsonSaveAs(content, j.fileName || 'data.json'));
      if (!res) return;
      j.file = res.file;
      j.fileName = res.file.split(/[\\/]/).pop();
    } else {
      await call(ipc.jsonSave(j.file, content));
    }
    j.dirty = false;
    j.codeDraft = null;
    j.codeValid = true;
    updateJsonHeader();
    if (j.view === 'code') {
      renderJsonCode();
      setCodeStatus('已保存', 'ok');
    }
    toast('已保存 ' + j.fileName);
  } catch (e) {
    reportError(e);
  }
}

$('#jsonTree').addEventListener('click', (e) => {
  const act = e.target.closest('[data-act]');
  if (act) {
    const p = JSON.parse(act.dataset.path);
    const kind = act.dataset.act;
    if (kind === 'toggle') {
      const k = jsonPath(p);
      if (state.json.open.has(k)) state.json.open.delete(k);
      else state.json.open.add(k);
      renderJsonTree();
    } else if (kind === 'add') {
      addJsonNode(p);
    } else if (kind === 'edit') {
      editJsonNode(p);
    } else if (kind === 'delete') {
      deleteJsonNode(p);
    }
    return;
  }
  const more = e.target.closest('[data-more]');
  if (more) {
    state.json.more.add(more.dataset.more);
    renderJsonTree();
    return;
  }
  const row = e.target.closest('.j-row');
  if (row) {
    state.json.current = row.dataset.path;
    document.querySelectorAll('#jsonTree .j-row.j-current').forEach((el) => el.classList.remove('j-current'));
    row.classList.add('j-current');
  }
});

$('#jsonKeyList').addEventListener('click', (e) => {
  const item = e.target.closest('.obj[data-jsonpath]');
  if (!item || !state.json) return;
  const path = JSON.parse(item.dataset.jsonpath);
  state.json.open.add(jsonPath([]));
  let acc = [];
  for (const k of path) {
    acc = acc.concat([k]);
    state.json.open.add(jsonPath(acc));
  }
  state.json.current = jsonPath(path);
  setJsonView('tree');
  renderJsonTree();
  const row = [...document.querySelectorAll('#jsonTree .j-row')].find((el) => el.dataset.path === jsonPath(path));
  if (row) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
});

/* ================= JSON 右键菜单 ================= */
let ctxMenuEl = null;

function closeCtxMenu() {
  if (ctxMenuEl) {
    ctxMenuEl.remove();
    ctxMenuEl = null;
  }
}

function showCtxMenu(x, y, items) {
  closeCtxMenu();
  const el = document.createElement('div');
  el.className = 'ctx-menu glass';
  el.innerHTML = items
    .map((it, i) => {
      if (it === 'sep') return '<div class="ctx-sep"></div>';
      return `<button type="button" data-i="${i}"${it.disabled ? ' disabled' : ''}>${
        it.icon ? `<svg viewBox="0 0 24 24"><use href="#${it.icon}"/></svg>` : ''
      }<span>${esc(it.label)}</span></button>`;
    })
    .join('');
  document.body.appendChild(el);
  const rect = el.getBoundingClientRect();
  el.style.left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8)) + 'px';
  el.style.top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8)) + 'px';
  el.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-i]');
    if (!btn) return;
    const item = items[Number(btn.dataset.i)];
    closeCtxMenu();
    if (item && item.action) item.action();
  });
  ctxMenuEl = el;
}

document.addEventListener(
  'pointerdown',
  (e) => {
    if (ctxMenuEl && !ctxMenuEl.contains(e.target)) closeCtxMenu();
  },
  true
);
document.addEventListener(
  'keydown',
  (e) => {
    if (e.key === 'Escape') closeCtxMenu();
  },
  true
);
window.addEventListener('blur', closeCtxMenu);

/** 复制到系统剪贴板 */
async function copyJsonText(text, message) {
  try {
    await call(ipc.clipboardWrite(String(text)));
    toast(message);
  } catch (e) {
    reportError(e);
  }
}

function jsonValueText(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'object') return JSON.stringify(v, null, 2);
  return String(v);
}

function jsonKeyValueText(key, v) {
  const val = v === undefined ? 'null' : JSON.stringify(v, null, 2);
  return JSON.stringify(key) + ': ' + val;
}

/** 该节点复制为 JSON：对象属性带键输出，数组元素/根节点输出值本身 */
function jsonNodeAsJson(path, value) {
  const val = value === undefined ? null : value;
  if (!path.length) return JSON.stringify(val, null, 2);
  const parent = getAtPath(path.slice(0, -1));
  if (Array.isArray(parent)) return JSON.stringify(val, null, 2);
  return JSON.stringify({ [path[path.length - 1]]: val }, null, 2);
}

/** 扫描代码文本，返回每个节点的路径与字符区间；解析失败返回 null */
function scanJsonNodes(text) {
  let i = 0;
  const n = text.length;
  const nodes = [];
  const fail = () => {
    throw new Error('invalid json');
  };
  const ws = () => {
    while (i < n && /\s/.test(text[i])) i++;
  };
  const str = () => {
    const start = i;
    i++;
    while (i < n) {
      const c = text[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '"') {
        i++;
        return JSON.parse(text.slice(start, i));
      }
      i++;
    }
    fail();
  };
  const value = (path) => {
    ws();
    const start = i;
    const c = text[i];
    if (c === '{') {
      i++;
      ws();
      if (text[i] === '}') {
        i++;
        nodes.push({ path, start, end: i });
        return;
      }
      for (;;) {
        ws();
        const k = str();
        ws();
        if (text[i] !== ':') fail();
        i++;
        value(path.concat([k]));
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          break;
        }
        fail();
      }
      nodes.push({ path, start, end: i });
      return;
    }
    if (c === '[') {
      i++;
      ws();
      if (text[i] === ']') {
        i++;
        nodes.push({ path, start, end: i });
        return;
      }
      let idx = 0;
      for (;;) {
        value(path.concat([idx++]));
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          break;
        }
        fail();
      }
      nodes.push({ path, start, end: i });
      return;
    }
    if (c === '"') {
      str();
      nodes.push({ path, start, end: i });
      return;
    }
    const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i));
    if (!m) fail();
    i += m[0].length;
    nodes.push({ path, start, end: i });
  };
  try {
    value([]);
    return nodes;
  } catch (_) {
    return null;
  }
}

/** 在代码文本中定位指定路径对应的节点区间 */
function locateJsonNode(text, path) {
  const nodes = scanJsonNodes(text);
  if (!nodes) return null;
  const key = jsonPath(path);
  let found = null;
  for (const nd of nodes) {
    if (jsonPath(nd.path) === key) found = nd;
  }
  return found;
}

/** 根据光标位置找到最内层节点路径 */
function locateJsonPathAt(text, offset) {
  const nodes = scanJsonNodes(text);
  if (!nodes) return null;
  let best = null;
  for (const nd of nodes) {
    if (offset >= nd.start && offset <= nd.end) {
      if (
        !best ||
        nd.path.length > best.path.length ||
        (nd.path.length === best.path.length && nd.end - nd.start < best.end - best.start)
      ) {
        best = nd;
      }
    }
  }
  return best ? best.path : [];
}

/** 定位到代码视图并选中对应节点 */
function revealJsonInCode(path) {
  if (!state.json) return;
  if (state.json.view !== 'code') setJsonView('code');
  const ta = $('#jsonEditor');
  const code = ta.value;
  const range = locateJsonNode(code, path);
  if (!range) {
    toast('代码内容不是有效 JSON，无法定位', 'err');
    return;
  }
  ta.focus();
  ta.setSelectionRange(range.start, range.end);
  const line = code.slice(0, range.start).split('\n').length - 1;
  const lh = parseFloat(getComputedStyle(ta).lineHeight) || 20;
  ta.scrollTop = Math.max(0, line * lh - ta.clientHeight / 3);
  ta.scrollLeft = 0;
  syncCodeScroll();
}

/** 定位到可视化视图并高亮、滚动到对应节点 */
function revealJsonInTree(path) {
  if (!state.json) return;
  state.json.open.add(jsonPath([]));
  const acc = [];
  for (const k of path) {
    acc.push(k);
    state.json.open.add(jsonPath(acc));
  }
  state.json.current = jsonPath(path);
  setJsonView('tree');
  if (state.json.view !== 'tree') return;
  const row = [...document.querySelectorAll('#jsonTree .j-row')].find((el) => el.dataset.path === jsonPath(path));
  if (row) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

// 可视化视图：行右键菜单
$('#jsonTree').addEventListener('contextmenu', (e) => {
  if (!state.json) return;
  const row = e.target.closest('.j-row');
  if (!row) return;
  e.preventDefault();
  const path = JSON.parse(row.dataset.path);
  const isRoot = path.length === 0;
  const value = getAtPath(path);
  const keyName = isRoot ? '' : String(path[path.length - 1]);

  state.json.current = row.dataset.path;
  document.querySelectorAll('#jsonTree .j-row.j-current').forEach((el) => el.classList.remove('j-current'));
  row.classList.add('j-current');

  showCtxMenu(e.clientX, e.clientY, [
    { label: '复制键名', icon: 'i-key', disabled: isRoot, action: () => copyJsonText(keyName, '已复制键名') },
    { label: '复制值', icon: 'i-brace', action: () => copyJsonText(jsonValueText(value), '已复制值') },
    {
      label: '复制键名和值',
      icon: 'i-key',
      disabled: isRoot,
      action: () => copyJsonText(jsonKeyValueText(keyName, value), '已复制键名和值'),
    },
    'sep',
    { label: '复制为 JSON', icon: 'i-brace', action: () => copyJsonText(jsonNodeAsJson(path, value), '已复制 JSON') },
    { label: '定位到代码', icon: 'i-code', action: () => revealJsonInCode(path) },
  ]);
});

// 代码视图：右键菜单
$('#jsonEditor').addEventListener('contextmenu', (e) => {
  if (!state.json) return;
  e.preventDefault();
  const ta = e.currentTarget;
  const hasSelection = ta.selectionEnd > ta.selectionStart;

  showCtxMenu(e.clientX, e.clientY, [
    {
      label: '复制',
      disabled: !hasSelection,
      action: () => copyJsonText(ta.value.slice(ta.selectionStart, ta.selectionEnd), '已复制'),
    },
    {
      label: '粘贴',
      action: async () => {
        try {
          const text = await call(ipc.clipboardRead());
          if (!text) return;
          ta.focus();
          const ok = document.execCommand('insertText', false, text);
          if (!ok) {
            const s = ta.selectionStart;
            const en = ta.selectionEnd;
            ta.value = ta.value.slice(0, s) + text + ta.value.slice(en);
            ta.selectionStart = ta.selectionEnd = s + text.length;
            onCodeInput();
          }
        } catch (err) {
          reportError(err);
        }
      },
    },
    'sep',
    {
      label: '定位到可视化视图',
      icon: 'i-brace',
      action: () => {
        const path = locateJsonPathAt(ta.value, ta.selectionStart);
        if (path === null) {
          toast('代码存在语法错误，无法定位', 'err');
          return;
        }
        revealJsonInTree(path);
      },
    },
  ]);
});

document.querySelectorAll('#jsonViewSeg button').forEach((b) => {
  b.addEventListener('click', () => setJsonView(b.dataset.view));
});

$('#btnJsonAdd').addEventListener('click', () => {
  if (!state.json) return;
  addJsonNode([]);
});
$('#btnJsonSave').addEventListener('click', () => saveJson(false));
$('#btnJsonSaveAs').addEventListener('click', () => saveJson(true));
$('#btnFormat').addEventListener('click', formatJsonCode);
$('#btnMinify').addEventListener('click', minifyJsonCode);

$('#jsonEditor').addEventListener('input', onCodeInput);
$('#jsonEditor').addEventListener('scroll', syncCodeScroll);
$('#jsonEditor').addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const ta = $('#jsonEditor');
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    ta.value = ta.value.slice(0, start) + '  ' + ta.value.slice(end);
    ta.selectionStart = ta.selectionEnd = start + 2;
    onCodeInput();
  }
});

/* ================= 设置 / 文件关联 ================= */
async function openSettings() {
  openModal({
    kicker: '设置',
    title: '文件关联',
    body: `
      <div class="assoc-head">
        <div>
          <div class="assoc-title">双击文件用本程序打开</div>
          <div class="assoc-sub">关联写入当前 Windows 用户（无需管理员权限），随时可以取消。</div>
        </div>
      </div>
      <div class="assoc-list" id="assocList"><div class="empty-note">读取中…</div></div>
      <div class="assoc-note" id="assocNote"></div>`,
    foot: `<button class="btn primary" id="mClose">完成</button>`,
    wide: true,
  });
  $('#mClose').addEventListener('click', closeModal);

  $('#assocList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-assoc]');
    if (!btn || btn.disabled) return;
    const ext = btn.dataset.assoc;
    const enable = btn.dataset.enable === '1';
    btn.disabled = true;
    try {
      await call(ipc.assocSet({ ext, enable }));
      toast(enable ? `已关联 ${ext}` : `已取消关联 ${ext}`);
      await renderAssocStatus();
    } catch (err) {
      reportError(err);
      btn.disabled = false;
    }
  });

  await renderAssocStatus();
}

async function renderAssocStatus() {
  const list = $('#assocList');
  const note = $('#assocNote');
  if (!list) return;
  let st;
  try {
    st = await call(ipc.assocStatus());
  } catch (e) {
    list.innerHTML = `<div class="empty-note">${esc(e.message)}</div>`;
    return;
  }

  list.innerHTML = st.items
    .map((it) => {
      const stateText = it.linked
        ? it.userChoice && !it.userChoiceMine
          ? '已写入关联，但系统默认应用仍指向其他程序'
          : '已关联到 SQLite Glass'
        : it.current
          ? '当前由其他程序关联'
          : '未关联';
      return `<div class="assoc-row">
        <div class="assoc-ext">${esc(it.ext)}</div>
        <div class="assoc-meta">
          <div class="assoc-name">${esc(it.label)}</div>
          <div class="assoc-state${it.linked ? ' on' : ''}">${esc(stateText)}</div>
        </div>
        <button class="btn sm${it.linked ? '' : ' primary'}" data-assoc="${esc(it.ext)}" data-enable="${it.linked ? '0' : '1'}" ${st.writable ? '' : 'disabled'}>${it.linked ? '取消关联' : '关联'}</button>
      </div>`;
    })
    .join('');

  if (!st.supported) {
    note.textContent = '当前系统不是 Windows，暂不支持文件关联。';
  } else if (st.dev) {
    note.textContent = '开发模式：文件关联仅在打包后的程序中可用。';
  } else {
    note.textContent = '程序路径：' + st.exe;
  }
}

/* ================= 事件绑定 ================= */
$('#btnOpen').addEventListener('click', openDb);
$('#btnOpen2').addEventListener('click', openDb);
$('#btnCreate').addEventListener('click', createNew);
$('#btnCreate2').addEventListener('click', createNew);
$('#btnRefresh').addEventListener('click', () => {
  state.selection.clear();
  updateSelectionUI();
  loadObjects();
  loadRows();
  if (state.tab === 'structure') loadStructure();
  refreshHistory();
});
$('#btnInsert').addEventListener('click', openInsertDialog);
$('#btnDelete').addEventListener('click', openDeleteConfirm);
$('#btnSettings').addEventListener('click', openSettings);

$('#structBody').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-edit-col]');
  if (btn) openColumnEditor(btn.dataset.editCol);
});

$('#objList').addEventListener('click', (e) => {
  const item = e.target.closest('.obj[data-table]');
  if (item) selectTable(item.dataset.table);
});

let objSearchTimer = null;
$('#objSearch').addEventListener('input', () => {
  if (state.mode !== 'db') return;
  clearTimeout(objSearchTimer);
  objSearchTimer = setTimeout(renderObjectList, 120);
});

let rowSearchTimer = null;
$('#rowSearch').addEventListener('input', () => {
  const val = $('#rowSearch').value.trim();
  $('#rowSearchClear').classList.toggle('hidden', !val);
  clearTimeout(rowSearchTimer);
  rowSearchTimer = setTimeout(() => {
    state.filter = val;
    state.page = 0;
    state.selection.clear();
    updateSelectionUI();
    loadRows();
  }, 280);
});
$('#rowSearchClear').addEventListener('click', () => {
  $('#rowSearch').value = '';
  $('#rowSearchClear').classList.add('hidden');
  state.filter = '';
  state.page = 0;
  loadRows();
});

$('#gridBody').addEventListener('click', (e) => {
  const check = e.target.closest('.row-check');
  if (check) {
    const tr = check.closest('tr');
    toggleRowSelection(tr.dataset.key, check.checked);
    return;
  }
  const td = e.target.closest('td');
  const tr = e.target.closest('tr');
  if (!td || !tr || !state.data) return;
  if (td.classList.contains('check') || td.classList.contains('idx')) return;
  const allCells = [...tr.children];
  const index = allCells.indexOf(td) - 2;
  if (index < 0) return;
  openCellEditor(tr, index);
});

$('#gridHead').addEventListener('change', (e) => {
  if (e.target.id !== 'checkAll' || !state.data) return;
  const on = e.target.checked;
  state.selection.clear();
  state.data.rows.forEach((r) => {
    const k = rowKeyOf(r, state.data);
    if (k && on) state.selection.add(k);
  });
  document.querySelectorAll('#gridBody tr').forEach((tr) => tr.classList.toggle('selected', on));
  document.querySelectorAll('.row-check').forEach((c) => (c.checked = on));
  updateSelectionUI();
});

$('#prevPage').addEventListener('click', () => {
  if (state.page > 0) {
    state.page--;
    state.selection.clear();
    updateSelectionUI();
    loadRows();
  }
});
$('#nextPage').addEventListener('click', () => {
  const total = state.data ? state.data.total : 0;
  if ((state.page + 1) * state.pageSize < total) {
    state.page++;
    state.selection.clear();
    updateSelectionUI();
    loadRows();
  }
});
$('#pageSize').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-size]');
  if (!btn) return;
  state.pageSize = Number(btn.dataset.size);
  state.page = 0;
  document.querySelectorAll('#pageSize button').forEach((b) => b.classList.toggle('active', b === btn));
  loadRows();
});

$('#btnRun').addEventListener('click', runSQL);
$('#sqlInput').addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    hideSqlSuggest();
    runSQL();
    return;
  }
  if (sqlSuggest.open) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveSqlSuggest(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveSqlSuggest(-1); }
    else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); applySqlSuggest(sqlSuggest.active); }
    else if (e.key === 'Escape') { e.preventDefault(); hideSqlSuggest(); }
    else if (e.key === 'PageDown') { e.preventDefault(); moveSqlSuggest(5); }
    else if (e.key === 'PageUp') { e.preventDefault(); moveSqlSuggest(-5); }
  }
});
$('#sqlInput').addEventListener('input', () => {
  updateSqlHighlight();
  updateSqlSuggest();
});
$('#sqlInput').addEventListener('click', updateSqlSuggest);
$('#sqlInput').addEventListener('scroll', () => {
  updateSqlHighlight();
  if (sqlSuggest.open) positionSqlSuggest();
});
$('#sqlInput').addEventListener('blur', () => setTimeout(hideSqlSuggest, 120));
$('#sqlSuggest').addEventListener('mousedown', (e) => {
  const item = e.target.closest('.sg-item');
  if (!item) return;
  e.preventDefault(); // 保持 textarea 焦点
  applySqlSuggest(Number(item.dataset.i));
});
$('#sqlSuggest').addEventListener('mousemove', (e) => {
  const item = e.target.closest('.sg-item');
  if (!item) return;
  const idx = Number(item.dataset.i);
  if (idx !== sqlSuggest.active) {
    sqlSuggest.active = idx;
    renderSqlSuggest(sqlSuggest.items);
  }
});
document.addEventListener('mousedown', (e) => {
  if (e.target.closest('#sqlSuggest') || e.target.closest('#sqlInput')) return;
  hideSqlSuggest();
}, true);
window.addEventListener('resize', () => { if (sqlSuggest.open) positionSqlSuggest(); });

/* 窗口控制 */
$('#btnMin').addEventListener('click', () => ipc.winMinimize());
$('#btnMax').addEventListener('click', () => ipc.winToggleMax());
$('#btnClose').addEventListener('click', () => ipc.winClose());
document.querySelector('.titlebar').addEventListener('dblclick', (e) => {
  if (!e.target.closest('button')) ipc.winToggleMax();
});
ipc.onWindowState(({ maximized }) => {
  $('#maxIcon').setAttribute('href', maximized ? '#i-restore' : '#i-max');
});
ipc.onAssocAutodone(({ exts }) => {
  if (exts && exts.length) toast(`已自动关联 ${exts.join('、')}，可在「设置」中随时取消`);
});
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') {
    e.preventDefault();
    openDb();
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    if (state.mode === 'json') {
      e.preventDefault();
      saveJson(false);
    }
  }
});

/* 主题 */
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('#themeIcon').setAttribute('href', theme === 'dark' ? '#i-sun' : '#i-moon');
  $('#themeBtn').title = theme === 'dark' ? '切换到浅色' : '切换到深色';
  localStorage.setItem('theme', theme);
}
$('#themeBtn').addEventListener('click', () => {
  applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
});
applyTheme(localStorage.getItem('theme') || (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));

/* 拖放打开 */
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  $('#dropVeil').classList.remove('hidden');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) $('#dropVeil').classList.add('hidden');
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('#dropVeil').classList.add('hidden');
  const file = e.dataTransfer.files && e.dataTransfer.files[0];
  if (!file) return;
  try {
    const filePath = ipc.pathForFile(file);
    if (!filePath) throw new Error('无法读取文件路径');
    if (isJsonPath(filePath)) {
      await openJsonPath(filePath);
    } else {
      if (!(await guardJsonDirty())) return;
      await openAnyFile(filePath);
    }
  } catch (err) {
    reportError(err);
  }
});

/* 初始化 */
(async function init() {
  ipc.onOpenFile(async (file) => {
    try {
      await openAnyFile(file);
    } catch (e) {
      reportError(e);
    }
  });

  try {
    const info = await call(ipc.current());
    if (info) applyOpened(info);
    else showEmpty();
  } catch (_) {
    showEmpty();
  }
  updateSqlHighlight();
})();
