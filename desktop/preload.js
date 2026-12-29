'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('naiDesktop', {
  isDesktop: true,
  platform: process.platform,
  openOutputsFolder: () => ipcRenderer.invoke('desktop:open-outputs'),
  openDataFolder: () => ipcRenderer.invoke('desktop:open-data'),
  getRuntimeInfo: () => ipcRenderer.invoke('desktop:runtime-info'),
});
