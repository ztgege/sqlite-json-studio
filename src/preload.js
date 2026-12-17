'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (channel, payload) => ipcRenderer.invoke(channel, payload);

contextBridge.exposeInMainWorld('api', {
  openDialog: () => invoke('db:open'),
  openPath: (file) => invoke('db:openPath', file),
  createDialog: () => invoke('db:create'),
  pickOpenFile: () => invoke('file:pickOpen'),
  readSqlPath: (file) => invoke('sql:readPath', file),
  close: () => invoke('db:close'),
  current: () => invoke('db:current'),
  list: () => invoke('db:list'),
  rows: (p) => invoke('db:rows', p),
  updateCell: (p) => invoke('db:updateCell', p),
  insertRow: (p) => invoke('db:insertRow', p),
  deleteRows: (p) => invoke('db:deleteRows', p),
  runSQL: (sql) => invoke('db:runSQL', { sql }),
  tableInfo: (table) => invoke('db:tableInfo', { table }),
  history: () => invoke('db:history'),
  undo: (id) => invoke('db:undo', { id }),
  clearHistory: () => invoke('db:clearHistory'),
  dropTable: (table) => invoke('db:dropTable', { table }),
  alterColumn: (p) => invoke('db:alterColumn', p),
  exportData: (p) => invoke('db:exportData', p),
  assocStatus: () => invoke('assoc:status'),
  assocSet: (p) => invoke('assoc:set', p),
  jsonOpen: () => invoke('json:open'),
  jsonCreate: () => invoke('json:create'),
  jsonOpenPath: (file) => invoke('json:openPath', file),
  jsonSave: (file, content) => invoke('json:save', { file, content }),
  jsonSaveAs: (content, suggestName) => invoke('json:saveAs', { content, suggestName }),
  winMinimize: () => invoke('win:minimize'),
  winToggleMax: () => invoke('win:toggleMax'),
  winClose: () => invoke('win:close'),
  onWindowState: (cb) => ipcRenderer.on('win:state', (_e, s) => cb(s)),
  onOpenFile: (cb) => ipcRenderer.on('open:file', (_e, file) => cb(file)),
  pathForFile: (file) => webUtils.getPathForFile(file),
  clipboardWrite: (text) => invoke('clipboard:write', { text }),
  clipboardRead: () => invoke('clipboard:read'),
  onAssocAutodone: (cb) => ipcRenderer.on('assoc:autodone', (_e, p) => cb(p)),
});
