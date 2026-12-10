const { app, BrowserWindow, shell, Menu, ipcMain, Notification } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { OAuthFlow } = require('./oauth-flow');
const { createNativeUpdater } = require(app.isPackaged ? './integration/native-updater.cjs' : '../desktop-integration/native-updater.cjs');
const institution = require(app.isPackaged ? './integration/institution-config.cjs' : '../desktop-integration/institution-config.cjs');
const diagnostics = require(app.isPackaged ? './integration/structured-log.cjs' : '../desktop-integration/structured-log.cjs').createStructuredLogger({ directory: path.join(app.getPath('userData'), 'logs'), component: 'admin' });

let mainWindow = null;
let appUpdater;
const trustedFrame = event => mainWindow && event.sender === mainWindow.webContents
  && event.senderFrame === mainWindow.webContents.mainFrame
  && event.senderFrame?.url.split('#')[0] === pathToFileURL(path.join(__dirname, 'index.html')).href;
const oauth = new OAuthFlow({
  getLoginUrl: () => {
    const config = institution.read();
    if (!config) return null;
    const base = config.webUrl || `https://${config.firebase.projectId}.web.app/`;
    return new URL('admin-sign-in/', base.endsWith('/') ? base : new URL('.', base)).href;
  },
  getProjectId: () => institution.read()?.firebase?.projectId || null,
  diagnostics,
  openExternal: (url) => shell.openExternal(url),
  notify: (result) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('oauth-callback', result);
    }
  },
});

function openHttpsUrl(url) {
  try {
    if (new URL(url).protocol !== 'https:') return;
    shell.openExternal(url).catch((error) => diagnostics('warn', 'external.open.failed', { code: error.code || 'OPEN_FAILED' }));
  } catch (error) {
    diagnostics('warn', 'external.url.invalid', { code: 'INVALID_URL' });
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#f7f8fb',
    title: 'Tomeva Admin — Library Dashboard',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openHttpsUrl(url);
    return { action: 'deny' };
  });
  mainWindow.on('closed', () => {
    oauth.stop();
    mainWindow = null;
  });
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const viewMenu = [
    { role: 'reload' },
    { role: 'forceReload' },
    ...(!app.isPackaged ? [{ role: 'toggleDevTools' }] : []),
    { type: 'separator' },
    { role: 'resetZoom' },
    { role: 'zoomIn' },
    { role: 'zoomOut' },
    { type: 'separator' },
    { role: 'togglefullscreen' },
  ];
  const template = [
    ...(isMac ? [{ label: app.name, submenu: [{ role: 'about' }, { role: 'quit' }] }] : []),
    { label: 'View', submenu: viewMenu },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'close' }] },
    { label: 'Updates', submenu: [{ label: 'Check for updates', click: () => appUpdater?.check() }] },
    { label: 'Setup', submenu: [{ label: 'Import institution setup', click: () => institution.importConfiguration(mainWindow) }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

ipcMain.on('sign-in-google', async (event) => {
  if (!trustedFrame(event)) return;
  try {
    await oauth.start();
  } catch (error) {
    diagnostics('warn', 'oauth.start.failed', { code: error.code || 'OAUTH_START_FAILED' });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('oauth-callback', {
        error: 'sign_in_start_failed',
        errorDescription: error.code === 'EADDRINUSE'
          ? 'Another sign-in is using port 51734. Close the other Tomeva instance and try again.'
          : 'Could not open the browser sign-in. Please try again.',
      });
    }
  }
});

const gotTheLock = app.requestSingleInstanceLock();
ipcMain.handle('updates:releases', event => {
  if (!trustedFrame(event)) throw new Error('Untrusted window.');
  return require('./release-discovery.js').checkDesktopReleases(app.isPackaged ? require('./public-releases.json') : undefined);
});
ipcMain.handle('institution:read', event => {
  if (!trustedFrame(event)) throw new Error('Untrusted window.');
  return institution.read();
});
ipcMain.handle('institution:connect', (event, url) => {
  if (!trustedFrame(event)) throw new Error('Untrusted window.');
  return institution.connectFromPublicUrl(url);
});
ipcMain.on('desktop:notify', (event, type) => {
  if (!trustedFrame(event) || !['NEW_REQUEST', 'LIBRARIAN_MESSAGE'].includes(type) || !Notification.isSupported()) return;
  const notice = new Notification({ title: 'Tomeva Admin', body: type === 'NEW_REQUEST' ? 'A new library request is available.' : 'A new librarian message is available.' });
  notice.on('click', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.show(); mainWindow.focus();
    mainWindow.webContents.send('desktop:navigate', type === 'NEW_REQUEST' ? 'requests' : 'notifications');
  });
  notice.show();
});
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', (_, args) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      if (appUpdater?.accepts(args)) appUpdater.check();
    }
  });
  app.whenReady().then(() => {
    diagnostics('info', 'app.ready');
    buildMenu();
    createWindow();
    appUpdater = createNativeUpdater({ getUpdater: () => require('electron-updater').autoUpdater, getWindow: () => mainWindow, protocol: 'tomeva-admin', legacyWindows: require('./build-variant.json').legacyWindows });
    appUpdater.start();
    if (appUpdater.accepts(process.argv)) appUpdater.check();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', () => {
  oauth.stop();
  if (process.platform !== 'darwin') app.quit();
});
app.on('will-quit', () => appUpdater?.stop());
app.on('open-url', (event, url) => { event.preventDefault(); if (appUpdater?.accepts([url])) appUpdater.check(); });
