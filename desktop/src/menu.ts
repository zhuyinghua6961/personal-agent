import { app, Menu, type MenuItemConstructorOptions } from 'electron';

export interface MenuCallbacks {
  openSetup: () => void;
  openUpdates: (tab: 'updates' | 'changelog') => void;
  openExternalAdmin: () => void;
  hasServer: () => boolean;
  toggleWindow: () => void;
  reload: () => void;
  quit: () => void;
}

export function buildAppMenu(callbacks: MenuCallbacks): Menu {
  const isMac = process.platform === 'darwin';
  const serverItems: MenuItemConstructorOptions[] = [
    { label: '切换服务器…', accelerator: 'CmdOrCtrl+,', click: callbacks.openSetup },
    {
      label: '在浏览器中打开管理后台',
      enabled: callbacks.hasServer(),
      click: callbacks.openExternalAdmin,
    },
  ];
  const updateItems: MenuItemConstructorOptions[] = [
    { label: '检查更新…', click: () => callbacks.openUpdates('updates') },
    { label: '更新日志…', click: () => callbacks.openUpdates('changelog') },
  ];

  const template: MenuItemConstructorOptions[] = [];

  if (isMac) {
    template.push({
      label: app.name,
      submenu: [
        { role: 'about', label: '关于 Personal Agent' },
        ...updateItems,
        { type: 'separator' },
        ...serverItems,
        { type: 'separator' },
        { role: 'services', label: '服务' },
        { type: 'separator' },
        { role: 'hide', label: '隐藏 Personal Agent' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { label: '退出 Personal Agent', accelerator: 'Command+Q', click: callbacks.quit },
      ],
    });
  } else {
    template.push({
      label: '文件',
      submenu: [
        ...serverItems,
        { type: 'separator' },
        { label: '隐藏窗口', click: callbacks.toggleWindow },
        { label: '退出', accelerator: 'Ctrl+Q', click: callbacks.quit },
      ],
    });
  }

  template.push(
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '拷贝' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', accelerator: 'CmdOrCtrl+R', click: callbacks.reload },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'close', label: '关闭窗口' },
      ],
    },
  );

  if (!isMac) {
    template.push({
      label: '帮助',
      submenu: [
        ...updateItems,
        { type: 'separator' },
        { role: 'about', label: '关于 Personal Agent' },
      ],
    });
  }

  return Menu.buildFromTemplate(template);
}
