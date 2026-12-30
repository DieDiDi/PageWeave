const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('webkit', {
  messageHandlers: { notesPlugin: { postMessage: (msg) => ipcRenderer.invoke('plugin', msg) } },
});
