'use strict';

const { app, BrowserWindow, ipcMain, dialog, Menu, shell, screen, clipboard } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { DbManager } = require('./db');

const dbm = new DbManager();
let win = null;

/** 支持用命令行参数（或“打开方式”）直接打开数据库 / JSON 文件 */
function startupDbFile() {
  const args = process.argv.slice(1);
  const hit = args.find(
    (a) => /\.(db|sqlite|sqlite3|db3|s3db|json|geojson|jsonc|sql)$/i.test(a) && fs.existsSync(a)
  );
  return hit || null;
}

function createWindow() {
  const area = screen.getPrimaryDisplay().workAreaSize;
  win = new BrowserWindow({
    width: Math.min(1300, area.width - 40),
    height: Math.min(840, area.height - 40),
    minWidth: Math.min(980, area.width - 40),
    minHeight: Math.min(640, area.height - 40),
    frame: false,
    show: false,
    backgroundColor: '#101018',
    title: 'SQLite Glass',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.loadFile(path.join(__dirname, 'index.html'));
  win.once('ready-to-show', () => win.show());

  win.webContents.on('did-finish-load', () => {
    const file = startupDbFile();
    if (!file) return;
    win.webContents.send('open:file', file);
  });

  win.on('maximize', () => win.webContents.send('win:state', { maximized: true }));
  win.on('unmaximize', () => win.webContents.send('win:state', { maximized: false }));

  // 外部链接用系统浏览器打开
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // 屏蔽 Electron 原生右键菜单，改由渲染层自定义菜单
  win.webContents.on('context-menu', (e) => e.preventDefault());
}

function wrap(fn) {
  return async (event, payload) => {
    try {
      return { ok: true, data: await fn(payload) };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  };
}

/* ================= 文件关联（Windows 当前用户，无需管理员） ================= */
const ASSOC_ITEMS = [
  { ext: '.db', label: 'SQLite 数据库' },
  { ext: '.sqlite', label: 'SQLite 数据库' },
  { ext: '.sqlite3', label: 'SQLite 数据库' },
  { ext: '.json', label: 'JSON 文件' },
  { ext: '.sql', label: 'SQL 文件' },
];

const progIdFor = (ext) => 'SQLiteGlass' + ext.toLowerCase().replace(/[^a-z0-9]/g, '_');
const assocExe = () => process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
const isDevRun = () => !app.isPackaged || !!process.defaultApp;

let _oemEncoding = null;
// reg.exe 按系统 OEM 代码页输出（中文 Windows 为 GBK/936），用 UTF-8 解码会把中文路径读成乱码
function oemEncoding() {
  if (_oemEncoding) return _oemEncoding;
  let cp = 936;
  try {
    const out = execFileSync('chcp.com', [], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /(\d+)/.exec(out);
    if (m) cp = parseInt(m[1], 10);
  } catch (_) {}
  const map = { 65001: 'utf-8', 936: 'gbk', 950: 'big5', 932: 'shift_jis', 949: 'euc-kr', 1252: 'windows-1252' };
  _oemEncoding = map[cp] || 'utf-8';
  return _oemEncoding;
}

function regRun(args) {
  // 读取返回原始 Buffer，由调用方按正确代码页解码（写入时忽略输出）
  return execFileSync('reg', args, { encoding: null, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
}

function regQueryValue(key, name) {
  try {
    const out = new TextDecoder(oemEncoding()).decode(
      regRun(name ? ['query', key, '/v', name] : ['query', key, '/ve'])
    );
    const m = /REG_(?:EXPAND_)?SZ\s+(.+)/.exec(out);
    if (!m) return null;
    const v = m[1].trim();
    // 未设置的值会输出本地化占位符（如“(数值未设置)”），不应当作真实值
    if (/^\(.*(未设置|未設定|not set|valeur non d|nicht festgelegt).*\)$/i.test(v)) return null;
    return v;
  } catch (_) {
    return null;
  }
}

// 关联写入后通知资源管理器重新读取图标与关联，避免图标缓存不刷新
function notifyAssocChanged() {
  try {
    const ps =
      'Add-Type -Namespace Win32 -Name N -MemberDefinition \'' +
      '[DllImport("shell32.dll")] public static extern void SHChangeNotify(int wEventId, uint uFlags, System.IntPtr dwItem1, System.IntPtr dwItem2);' +
      '\'; [Win32.N]::SHChangeNotify(0x08000000, 0, [System.IntPtr]::Zero, [System.IntPtr]::Zero)';
    execFileSync('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true, stdio: 'ignore' });
  } catch (_) {}
  try {
    execFileSync('ie4uinit.exe', ['-show'], { windowsHide: true, stdio: 'ignore' });
  } catch (_) {}
}

function regSetValue(key, name, value) {
  const args = ['add', key];
  if (name) args.push('/v', name);
  else args.push('/ve');
  args.push('/t', 'REG_SZ', '/d', value, '/f');
  regRun(args);
}

function regDelete(key, valueName) {
  const args = ['delete', key];
  if (valueName) args.push('/v', valueName);
  else if (valueName === '') args.push('/ve');
  args.push('/f');
  try {
    regRun(args);
  } catch (_) {
    /* 不存在时忽略 */
  }
}

function assocStatusSync() {
  const exe = assocExe();
  const items = ASSOC_ITEMS.map((item) => {
    const progId = progIdFor(item.ext);
    const current = regQueryValue(`HKCU\\Software\\Classes\\${item.ext}`) || '';
    const command = regQueryValue(`HKCU\\Software\\Classes\\${progId}\\shell\\open\\command`) || '';
    const userChoice =
      regQueryValue(
        `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\${item.ext}\\UserChoice`,
        'ProgId'
      ) || '';
    return {
      ext: item.ext,
      label: item.label,
      progId,
      current,
      mine: current === progId,
      linked: current === progId && command.toLowerCase().includes(exe.toLowerCase()),
      userChoice,
      userChoiceMine: /sqliteglass/i.test(userChoice),
    };
  });
  return {
    platform: process.platform,
    supported: process.platform === 'win32',
    writable: process.platform === 'win32' && !isDevRun(),
    dev: isDevRun(),
    exe,
    items,
  };
}

function assocSetSync({ ext, enable } = {}) {
  const item = ASSOC_ITEMS.find((i) => i.ext === String(ext || '').toLowerCase());
  if (!item) throw new Error('不支持的文件类型：' + ext);
  if (process.platform !== 'win32') throw new Error('仅支持 Windows 文件关联');
  if (isDevRun()) throw new Error('开发模式下不支持修改文件关联，请使用打包后的程序');

  const progId = progIdFor(item.ext);
  const exe = assocExe();
  const extKey = `HKCU\\Software\\Classes\\${item.ext}`;
  const base = `HKCU\\Software\\Classes\\${progId}`;

  if (enable) {
    const current = regQueryValue(extKey);
    if (current && current !== progId) regSetValue(extKey, 'SQLiteGlassBackup', current);
    regSetValue(base, null, `SQLite Glass ${item.label}`);
    regSetValue(`${base}\\DefaultIcon`, null, `"${exe}",0`);
    regSetValue(`${base}\\shell\\open\\command`, null, `"${exe}" "%1"`);
    regSetValue(extKey, null, progId);
  } else {
    const backup = regQueryValue(extKey, 'SQLiteGlassBackup');
    if (backup) regSetValue(extKey, null, backup);
    else if ((regQueryValue(extKey) || '') === progId) regDelete(extKey, '');
    regDelete(extKey, 'SQLiteGlassBackup');
    regDelete(base);
  }
  notifyAssocChanged();
  return assocStatusSync();
}

/** 首次启动时自动关联支持的文件类型；升级后新增的后缀也会在下次启动时补齐（用 userData 标记文件去重） */
function autoAssocFirstRun() {
  if (process.platform !== 'win32' || isDevRun()) return;
  const marker = path.join(app.getPath('userData'), 'assoc-auto.done');

  let done = [];
  try {
    if (fs.existsSync(marker)) {
      const line = fs.readFileSync(marker, 'utf8').split('\n')[1] || '';
      done = line.split(',').map((s) => s.trim()).filter(Boolean);
    }
  } catch (_) {}

  const pending = ASSOC_ITEMS.map((i) => i.ext).filter((ext) => !done.includes(ext));
  if (!pending.length) return;

  const doneExts = [];
  pending.forEach((ext) => {
    try {
      assocSetSync({ ext, enable: true });
      doneExts.push(ext);
    } catch (_) {
      /* 个别失败不影响其余 */
    }
  });
  try {
    fs.writeFileSync(
      marker,
      new Date().toISOString() + '\n' + Array.from(new Set(done.concat(pending))).join(','),
      'utf8'
    );
  } catch (_) {}

  if (doneExts.length && win) {
    const send = () => {
      try {
        win.webContents.send('assoc:autodone', { exts: doneExts });
      } catch (_) {}
    };
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', send);
    else send();
  }
}

function registerIpc() {
  ipcMain.handle(
    'db:open',
    wrap(async () => {
      const res = await dialog.showOpenDialog(win, {
        title: '选择 SQLite 数据库文件',
        properties: ['openFile'],
        filters: [
          { name: 'SQLite 数据库', extensions: ['db', 'sqlite', 'sqlite3', 'db3', 's3db'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (res.canceled || !res.filePaths.length) return null;
      dbm.open(res.filePaths[0]);
      return { file: dbm.file, fileName: path.basename(dbm.file) };
    })
  );

  ipcMain.handle(
    'db:openPath',
    wrap(async (file) => {
      if (!file || !fs.existsSync(file)) throw new Error('文件不存在：' + file);
      dbm.open(file);
      return { file: dbm.file, fileName: path.basename(dbm.file) };
    })
  );

  ipcMain.handle(
    'db:create',
    wrap(async () => {
      const res = await dialog.showSaveDialog(win, {
        title: '新建 SQLite 数据库',
        defaultPath: path.join(app.getPath('documents'), '新建数据库.db'),
        filters: [{ name: 'SQLite 数据库', extensions: ['db'] }],
      });
      if (res.canceled || !res.filePath) return null;
      dbm.open(res.filePath);
      return { file: dbm.file, fileName: path.basename(dbm.file) };
    })
  );

  // 统一“打开文件/数据库”：只返回选中的路径，由渲染层按扩展名分发
  ipcMain.handle(
    'file:pickOpen',
    wrap(async () => {
      const res = await dialog.showOpenDialog(win, {
        title: '打开文件 / 数据库',
        properties: ['openFile'],
        filters: [
          { name: '支持的文件', extensions: ['db', 'sqlite', 'sqlite3', 'db3', 's3db', 'json', 'sql'] },
          { name: 'SQLite 数据库', extensions: ['db', 'sqlite', 'sqlite3', 'db3', 's3db'] },
          { name: 'JSON 文件', extensions: ['json', 'geojson', 'jsonc'] },
          { name: 'SQL 文件', extensions: ['sql'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (res.canceled || !res.filePaths.length) return null;
      const file = res.filePaths[0];
      return { file, fileName: path.basename(file) };
    })
  );

  ipcMain.handle(
    'sql:readPath',
    wrap(async (file) => {
      if (!file || !fs.existsSync(file)) throw new Error('文件不存在：' + file);
      const content = fs.readFileSync(file, 'utf8').replace(/^\ufeff/, '');
      return { file, fileName: path.basename(file), content };
    })
  );

  ipcMain.handle('db:close', wrap(async () => { dbm.close(); return true; }));
  ipcMain.handle(
    'db:current',
    wrap(async () => (dbm.isOpen ? { file: dbm.file, fileName: path.basename(dbm.file) } : null))
  );
  ipcMain.handle('db:list', wrap(async () => dbm.listObjects()));
  ipcMain.handle('db:rows', wrap(async (p) => dbm.rows(p)));
  ipcMain.handle('db:updateCell', wrap(async (p) => dbm.updateCell(p)));
  ipcMain.handle('db:insertRow', wrap(async (p) => dbm.insertRow(p)));
  ipcMain.handle('db:deleteRows', wrap(async (p) => dbm.deleteRows(p)));
  ipcMain.handle('db:runSQL', wrap(async (p) => dbm.runSQL(p && p.sql)));
  ipcMain.handle('db:tableInfo', wrap(async (p) => dbm.tableInfo(p && p.table)));
  ipcMain.handle('db:history', wrap(async () => dbm.historyList()));
  ipcMain.handle('db:undo', wrap(async (p) => dbm.undo(p && p.id)));
  ipcMain.handle('db:clearHistory', wrap(async () => {
    dbm.clearHistory();
    return dbm.historyList();
  }));
  ipcMain.handle('db:dropTable', wrap(async (p) => dbm.dropTable(p && p.table)));
  ipcMain.handle('db:alterColumn', wrap(async (p) => dbm.alterColumn(p)));

  ipcMain.handle('assoc:status', wrap(async () => assocStatusSync()));
  ipcMain.handle('assoc:set', wrap(async (p) => assocSetSync(p)));

  ipcMain.handle(
    'db:exportData',
    wrap(async (p) => {
      const table = p && p.table;
      const format = (p && p.format) || 'csv';
      const keys = p && p.keys;
      let content;
      let ext;
      if (format === 'json') {
        content = dbm.exportJSON(table, keys);
        ext = 'json';
      } else if (format === 'sql') {
        content = dbm.exportSQL(table, keys);
        ext = 'sql';
      } else {
        content = dbm.exportCSV(table, keys);
        ext = 'csv';
      }
      const res = await dialog.showSaveDialog(win, {
        title: `导出 ${ext.toUpperCase()}`,
        defaultPath: path.join(app.getPath('documents'), `${table}.${ext}`),
        filters: [{ name: ext.toUpperCase() + ' 文件', extensions: [ext] }],
      });
      if (res.canceled || !res.filePath) return { saved: false };
      fs.writeFileSync(res.filePath, content, 'utf8');
      return { saved: true, file: res.filePath };
    })
  );

  /* ---------- JSON 文件 ---------- */
  const readJsonFile = (file) => {
    const content = fs.readFileSync(file, 'utf8').replace(/^\ufeff/, '');
    return { file, fileName: path.basename(file), content };
  };

  ipcMain.handle(
    'json:open',
    wrap(async () => {
      const res = await dialog.showOpenDialog(win, {
        title: '打开 JSON 文件',
        properties: ['openFile'],
        filters: [
          { name: 'JSON 文件', extensions: ['json', 'geojson', 'jsonc', 'txt'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (res.canceled || !res.filePaths.length) return null;
      return readJsonFile(res.filePaths[0]);
    })
  );

  ipcMain.handle(
    'json:openPath',
    wrap(async (file) => {
      if (!file || !fs.existsSync(file)) throw new Error('文件不存在：' + file);
      return readJsonFile(file);
    })
  );

  ipcMain.handle(
    'json:create',
    wrap(async () => {
      const res = await dialog.showSaveDialog(win, {
        title: '新建 JSON 文件',
        defaultPath: path.join(app.getPath('documents'), '新建文件.json'),
        filters: [{ name: 'JSON 文件', extensions: ['json'] }],
      });
      if (res.canceled || !res.filePath) return null;
      fs.writeFileSync(res.filePath, '{\n}\n', 'utf8');
      return readJsonFile(res.filePath);
    })
  );

  ipcMain.handle(
    'json:save',
    wrap(async (p) => {
      fs.writeFileSync(p.file, p.content, 'utf8');
      return { file: p.file };
    })
  );

  ipcMain.handle(
    'json:saveAs',
    wrap(async (p) => {
      const res = await dialog.showSaveDialog(win, {
        title: '另存为 JSON',
        defaultPath: path.join(app.getPath('documents'), (p && p.suggestName) || 'data.json'),
        filters: [{ name: 'JSON 文件', extensions: ['json'] }],
      });
      if (res.canceled || !res.filePath) return null;
      fs.writeFileSync(res.filePath, p.content, 'utf8');
      return { file: res.filePath };
    })
  );

  /* ---------- 剪贴板 ---------- */
  ipcMain.handle('clipboard:write', wrap(async (p) => {
    clipboard.writeText(String((p && p.text) || ''));
    return true;
  }));
  ipcMain.handle('clipboard:read', wrap(async () => clipboard.readText() || ''));

  ipcMain.handle('win:minimize', wrap(async () => { win.minimize(); return true; }));
  ipcMain.handle('win:toggleMax', wrap(async () => {
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  }));
  ipcMain.handle('win:close', wrap(async () => { win.close(); return true; }));

  ipcMain.handle(
    'file:readAsDb',
    wrap(async (filePath) => {
      if (!filePath || !fs.existsSync(filePath)) throw new Error('文件不存在');
      dbm.open(filePath);
      return { file: dbm.file, fileName: path.basename(dbm.file) };
    })
  );
}

app.whenReady().then(() => {
  if (process.platform === 'win32') app.setAppUserModelId('com.sqliteglass.app');
  Menu.setApplicationMenu(null);
  registerIpc();
  createWindow();
  setImmediate(autoAssocFirstRun); // 首次启动自动关联文件，不阻塞窗口显示
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  dbm.close();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => dbm.close());
