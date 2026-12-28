'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const PACKAGE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

function validatePackageId(packageId) {
    if (typeof packageId !== 'string' || !PACKAGE_ID_PATTERN.test(packageId) ||
        packageId === '.' || packageId === '..' || packageId.endsWith('.') ||
        packageId.endsWith(' ') || RESERVED_WINDOWS_NAMES.test(packageId.split('.')[0].toLowerCase())) {
        throw new TypeError('Некорректный идентификатор пакета.');
    }
    return packageId;
}

const tempestAPI = Object.freeze({
    getSystemInfo: () => ipcRenderer.invoke('system:getInfo'),
    findDota: () => ipcRenderer.invoke('dota:find'),
    openDotaFolder: () => ipcRenderer.invoke('dota:openFolder'),
    launchDota: () => ipcRenderer.invoke('dota:launch'),
    checkDotaVersion: () => ipcRenderer.invoke('dota:version'),
    getCatalog: () => ipcRenderer.invoke('catalog:get'),
    refreshCatalog: () => ipcRenderer.invoke('catalog:refresh'),
    getPackageStatus: packageId => ipcRenderer.invoke('package:status', validatePackageId(packageId)),
    downloadPackage: packageId => ipcRenderer.invoke('package:download', validatePackageId(packageId)),
    removePackage: packageId => ipcRenderer.invoke('package:remove', validatePackageId(packageId))
});

contextBridge.exposeInMainWorld('tempest', tempestAPI);