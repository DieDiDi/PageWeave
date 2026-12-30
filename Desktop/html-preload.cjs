const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('webkit', {
  messageHandlers: {
    htmlChange: {
      postMessage: (dirty) => ipcRenderer.send('html-change', Boolean(dirty)),
    },
  },
});

contextBridge.exposeInMainWorld('__pwBoardPassthrough', (payload) => {
  ipcRenderer.send('board-passthrough', payload);
});
