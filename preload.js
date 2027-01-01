const { contextBridge } = require("electron");
contextBridge.exposeInMainWorld("tempestCore", Object.freeze({
  appVersion: "1.0.0"
}));
