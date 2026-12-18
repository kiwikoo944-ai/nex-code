const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nexFiles', {
  openFile: () => ipcRenderer.invoke('file:open'),
  openFolder: () => ipcRenderer.invoke('workspace:open'),
  refreshWorkspace: (workspacePath) => ipcRenderer.invoke('workspace:refresh', workspacePath),
  searchWorkspace: (data) => ipcRenderer.invoke('workspace:search', data),
  createFolder: (data) => ipcRenderer.invoke('workspace:create-folder', data),
  importFiles: (data) => ipcRenderer.invoke('workspace:import-files', data),
  importFolder: (data) => ipcRenderer.invoke('workspace:import-folder', data),
  readFile: (filePath) => ipcRenderer.invoke('file:read', filePath),
  createFile: (options) => ipcRenderer.invoke('file:create', options),
  saveFileAs: (data) => ipcRenderer.invoke('file:save-as', data),
  saveFile: (data) => ipcRenderer.invoke('file:save', data),
  listArchives: () => ipcRenderer.invoke('archive:list'),
  getArchiveDetails: (id) => ipcRenderer.invoke('archive:details', id),
  renameEntry: (data) => ipcRenderer.invoke('workspace:rename', data),
  moveEntry: (data) => ipcRenderer.invoke('workspace:move', data),
  deleteEntry: (data) => ipcRenderer.invoke('workspace:delete', data),
  clearFolder: (data) => ipcRenderer.invoke('workspace:clear-folder', data),
  getAiKeyStatus: () => ipcRenderer.invoke('ai:keys:status'),
  saveAiKey: (data) => ipcRenderer.invoke('ai:keys:save', data),
  removeAiKey: (provider) => ipcRenderer.invoke('ai:keys:remove', provider),
  sendAiMessage: (data) => ipcRenderer.invoke('ai:chat', data),
  getGitHubClientId: () => ipcRenderer.invoke('github:client-id:get'),
  saveGitHubClientId: (clientId) => ipcRenderer.invoke('github:client-id:save', clientId),
  getGitHubAuthStatus: () => ipcRenderer.invoke('github:auth:status'),
  beginGitHubAuth: () => ipcRenderer.invoke('github:auth:begin'),
  pollGitHubAuth: () => ipcRenderer.invoke('github:auth:poll'),
  cancelGitHubAuth: () => ipcRenderer.invoke('github:auth:cancel'),
  disconnectGitHub: () => ipcRenderer.invoke('github:auth:disconnect'),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  startTerminal: (options) => ipcRenderer.invoke('terminal:start', options),
  writeTerminal: (command) => ipcRenderer.invoke('terminal:write', command),
  stopTerminal: () => ipcRenderer.invoke('terminal:stop'),
  onTerminalData: (callback) => {
    const listener = (_, message) => callback(message);
    ipcRenderer.on('terminal:data', listener);
    return () => ipcRenderer.removeListener('terminal:data', listener);
  }
});
