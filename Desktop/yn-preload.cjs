const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('webkit', {
  messageHandlers: {
    newApp3Notes: {
      postMessage: (body) => ipcRenderer.send('yn-message', body),
    },
  },
});

contextBridge.exposeInMainWorld('__pwBoardPassthrough', (payload) => {
  ipcRenderer.send('board-passthrough', payload);
});
