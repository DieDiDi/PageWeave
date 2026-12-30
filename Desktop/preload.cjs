const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pw', {
  call: (method, data) => ipcRenderer.invoke('do', method, data),
  onState: (fn) => ipcRenderer.on('pw-state', (_, state) => fn(state)),
  onPassthrough: (fn) => ipcRenderer.on('pw-passthrough', (_, payload) => fn(payload)),
  onProgress: (fn) => ipcRenderer.on('progress', (_, data) => fn(data)),
  onToast: (fn) => ipcRenderer.on('pw-toast', (_, msg) => fn(msg)),
  onCategoryEdit: (fn) => ipcRenderer.on('pw-edit-category', (_, payload) => fn(payload)),
  onPromptAction: (fn) => ipcRenderer.on('pw-prompt-action', (_, payload) => fn(payload)),
  onOpenDav: (fn) => ipcRenderer.on('pw-open-dav', (_, payload) => fn(payload)),
});
