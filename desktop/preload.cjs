'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('spaDesktop', {
  isDesktop: true,
  platform: process.platform,
  hide: () => ipcRenderer.send('spa:hide'),
  togglePin: () => ipcRenderer.invoke('spa:toggle-pin'),
  quit: () => ipcRenderer.send('spa:quit'),
  getInfo: () => ipcRenderer.invoke('spa:get-info')
});
