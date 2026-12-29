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
    launchDota: options => ipcRenderer.invoke('dota:launch', options),
    checkDotaVersion: () => ipcRenderer.invoke('dota:version'),
    getCatalog: () => ipcRenderer.invoke('catalog:get'),
    refreshCatalog: () => ipcRenderer.invoke('catalog:refresh'),
    getStatisticsProfile: () => ipcRenderer.invoke('statistics:getProfile'),
    connectSteamProfile: value => ipcRenderer.invoke('statistics:connect', value),
    disconnectSteamProfile: () => ipcRenderer.invoke('statistics:disconnect'),
    getStatistics: () => ipcRenderer.invoke('statistics:getData'),
    getStatisticsMatches: offset => ipcRenderer.invoke('statistics:getMatches', { offset }),
    getStatisticsMatchDetails: matchId => ipcRenderer.invoke('statistics:getMatchDetails', matchId),
    getPackageStatus: packageId => ipcRenderer.invoke('package:status', validatePackageId(packageId)),
    downloadPackage: packageId => ipcRenderer.invoke('package:download', validatePackageId(packageId)),
    removePackage: packageId => ipcRenderer.invoke('package:remove', validatePackageId(packageId)),
    getSkinCatalog: refresh => ipcRenderer.invoke('skinStudio:getCatalog', { refresh: refresh === true }),
    getInstalledSkinMods: () => ipcRenderer.invoke('skinStudio:getInstalled'),
    downloadSkinMod: (modId, styleIndex) => ipcRenderer.invoke('skinStudio:download', { modId, styleIndex }),
    installSkinMod: (modId, styleIndex) => ipcRenderer.invoke('skinStudio:install', { modId, styleIndex }),
    removeSkinMod: modId => ipcRenderer.invoke('skinStudio:remove', { modId }),
    openSkinDownloads: () => ipcRenderer.invoke('skinStudio:openDownloads')
});

contextBridge.exposeInMainWorld('tempest', tempestAPI);