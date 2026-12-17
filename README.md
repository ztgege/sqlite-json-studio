# sqlite-json-studio

iOS 毛玻璃风格的 SQLite 数据库查看与编辑工具，内置 JSON 可视化编辑器，基于 Electron 构建，支持 Windows。

<p align="center">
  <img src="build/icon.png" width="128" alt="SQLite Glass">
</p>

## 界面预览

![数据视图](.screenshots/01-data-dark.png)

| SQL 控制台 | 结构视图 |
| --- | --- |
| ![SQL 控制台](.screenshots/03-sql-console.png) | ![结构视图](.screenshots/02-structure-dark.png) |

| JSON 可视化编辑 | JSON 代码视图 |
| --- | --- |
| ![JSON 可视化](.screenshots/05-json-tree.png) | ![JSON 代码](.screenshots/06-json-code.png) |

浅色主题：

![浅色主题](.screenshots/04-data-light.png)

## 特性

**数据库**

- 打开 `.db` / `.sqlite` / `.sqlite3` / `.db3` / `.s3db` 文件，支持拖拽到窗口、命令行参数和文件关联打开
- 数据表 / 视图列表，支持按名称筛选
- 数据浏览：分页（50 / 100 / 200 条），当前表内搜索
- 单元格就地编辑，新增记录、批量删除记录（基于主键或 `rowid` 定位）
- 结构视图：字段、索引、触发器信息；修改字段名 / 类型 / NOT NULL / 默认值（自动重建表并保留索引与触发器）；删除表或视图
- 导出 CSV / JSON / SQL，可导出选中记录或整表
- SQL 控制台：语法高亮、关键字与表字段补全、`Ctrl + Enter` 执行、结果以表格展示
- 操作记录与回滚：改动前自动生成快照，最多保留 100 条，可回滚到任意一步（回滚会撤销该记录之后的全部操作）

**JSON**

- 可视化树形编辑与代码视图双向同步
- 新增 / 重命名 / 删除节点，实时校验
- 一键格式化 / 压缩，`Ctrl + S` 保存，支持另存为

**界面**

- 深色 / 浅色主题，首次启动跟随系统设置
- 毛玻璃质感、无边框窗口、自定义标题栏与右键菜单

## 快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl + O` | 打开文件 / 数据库 |
| `Ctrl + S` | 保存当前 JSON 文件 |
| `Ctrl + Enter` | 执行 SQL（SQL 控制台 / 弹窗确认） |
| `Esc` | 关闭弹窗、抽屉或菜单 |
| `Tab` / `↑` `↓` | SQL 补全中选择候选 |

## 文件关联

Windows 下首次启动会自动关联 `.db`、`.sqlite`、`.sqlite3`、`.json`、`.sql`（仅写入当前用户注册表 `HKCU`，无需管理员权限），可在「设置」中逐项开启或关闭。为避免误改系统关联，关联前的原值会备份并在取消关联时还原。

> 文件关联仅在打包后的程序中生效，`npm start` 开发模式下不可用。

## 技术栈

- Electron 45（主进程 + 渲染进程，`contextIsolation` 开启、`nodeIntegration` 关闭）
- 数据库访问使用 Electron 内置的 `node:sqlite`（`DatabaseSync`），无原生编译依赖
- 渲染层为原生 HTML / CSS / JavaScript，无前端框架、无打包器

## 开始使用

需要 Node.js 20 及以上版本。

```bash
npm install
npm start
```

## 打包

```bash
# electron-packager，输出到 dist/
npm run pack

# electron-builder，输出便携版单文件 exe 到 dist-portable/
npm run portable
```

## 项目结构

```
src/
  main.js      主进程：窗口、IPC、文件关联
  preload.js   预加载脚本：向渲染层暴露 window.api
  db.js        SQLite 读写、结构变更、操作记录与回滚、导出
  index.html   界面结构
  app.js       渲染层逻辑
  styles.css   毛玻璃与主题样式
build/         图标等打包资源
```

## 数据安全

- 所有文件读写都在本机完成，不发起任何网络请求
- 渲染层通过 CSP 限制只加载本地资源与内联样式
- 编辑前请自行备份重要数据库；操作记录中的快照保存在系统临时目录，应用退出后不保证长期保留

## 许可

[MIT](LICENSE)
