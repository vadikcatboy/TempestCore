'use strict';

const { app, BrowserWindow, Menu, ipcMain, shell } = require('electron');
const si = require('systeminformation');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Transform, Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { execFile, spawn } = require('child_process');
const { fileURLToPath } = require('url');
const zlib = require('zlib');
const { createSkinStudio } = require('./skin-studio');

// This app uses an in-window navigation UI, not a native Electron menu.
Menu.setApplicationMenu(null);

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();

let mainWindow = null;
let dotaPath = null;
let steamPath = null;
let dotaManifestPath = null;
let USER_DATA = null;
let CATALOG_CACHE_PATH = null;
let INSTALL_REGISTRY_PATH = null;
let cachedNvidiaInfo = null;
let cachedNvidiaTimestamp = 0;
let cachedNvidiaFailedAt = 0;
let catalogMemory = null;
const activePackageOperations = new Set();

const INDEX_PATH = path.resolve(__dirname, 'index.html');
const CATALOG_URL = 'https://raw.githubusercontent.com/vadikcatboy/TempestCore-Optimizations/main/manifest.json';
const CATALOG_MAX_SIZE = 2 * 1024 * 1024;
const PACKAGE_MAX_PART_SIZE = 2 * 1024 * 1024 * 1024;
const PACKAGE_MAX_TOTAL_SIZE = 4 * 1024 * 1024 * 1024;
const PACKAGE_MAX_PARTS = 32;
const RELEASE_OWNER = 'vadikcatboy';
const RELEASE_REPOSITORY = 'TempestCore-Optimizations';
const ALLOWED_REDIRECT_HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const LANGUAGE_DIRECTORIES = Object.freeze({ russian: 'dota_russian' });
const PACKAGE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const JOURNAL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

function initializePaths() {
    USER_DATA = app.getPath('userData');
    CATALOG_CACHE_PATH = path.join(USER_DATA, 'catalog-cache.json');
    INSTALL_REGISTRY_PATH = path.join(USER_DATA, 'install-registry.json');
}
function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function isInsideDirectory(parent, target) {
    const rel = path.relative(path.resolve(parent), path.resolve(target));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
function safeErrorMessage(error) {
    if (error?.code === 'ENOSPC') return 'На диске недостаточно свободного места.';
    if (['EACCES', 'EPERM'].includes(error?.code)) return 'Windows запретила доступ к файлу. Проверьте права доступа и закройте Dota 2.';
    if (error?.code === 'EBUSY') return 'Файл занят другой программой. Закройте Dota 2 и повторите попытку.';
    return error?.message || 'Произошла неизвестная ошибка.';
}
async function writeJsonAtomic(filePath, data) {
    const temp = `${filePath}.${crypto.randomUUID()}.tmp`;
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    try {
        const handle = await fs.promises.open(temp, 'wx');
        try {
            await handle.writeFile(JSON.stringify(data, null, 2));
            await handle.sync();
        } finally {
            await handle.close();
        }
        await fs.promises.rename(temp, filePath);
    } catch (e) {
        await fs.promises.rm(temp, { force: true }).catch(() => {});
        throw e;
    }
}
function execFilePromise(command, args, options = {}) {
    return new Promise((resolve, reject) => execFile(command, args, { windowsHide: true, timeout: 10000, ...options },
        (error, stdout, stderr) => error ? reject(error) : resolve({ stdout: stdout || '', stderr: stderr || '' })));
}
async function sha256File(filePath) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(filePath)) {
        hash.update(chunk);
    }
    return hash.digest('hex');
}
function isReservedWindowsName(id) {
    const base = id.split('.')[0].toLowerCase();
    return RESERVED_WINDOWS_NAMES.test(base);
}
function validatePackageId(id) {
    if (typeof id !== 'string' || !PACKAGE_ID_PATTERN.test(id) || id === '.' || id === '..' ||
        id.endsWith('.') || id.endsWith(' ') || isReservedWindowsName(id)) {
        throw new Error('Некорректный идентификатор пакета.');
    }
}
async function readInstallRegistry() {
    try {
        const data = JSON.parse(await fs.promises.readFile(INSTALL_REGISTRY_PATH, 'utf8'));
        if (!isPlainObject(data) || data.schema_version !== 1 || !isPlainObject(data.packages)) throw new Error('bad registry');
        const packages = Object.create(null);
        for (const id of Object.keys(data.packages)) {
            validatePackageId(id);
            if (Object.hasOwn(packages, id)) throw new Error('duplicate registry key');
            packages[id] = data.packages[id];
        }
        return { schema_version: 1, packages };
    } catch (e) {
        if (e.code === 'ENOENT') return { schema_version: 1, packages: Object.create(null) };
        throw new Error('Не удалось прочитать реестр установок. Он не будет перезаписан автоматически.');
    }
}
async function saveInstallRegistry(registry) {
    if (!isPlainObject(registry) || registry.schema_version !== 1 || !isPlainObject(registry.packages)) {
        throw new Error('Попытка сохранить некорректный реестр установок.');
    }
    const packages = Object.create(null);
    for (const id of Object.keys(registry.packages)) {
        validatePackageId(id);
        packages[id] = registry.packages[id];
    }
    await writeJsonAtomic(INSTALL_REGISTRY_PATH, { schema_version: 1, packages });
}

function isTrustedIpc(event) {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) return false;
    try {
        const u = new URL(event.senderFrame.url);
        return u.protocol === 'file:' && path.resolve(fileURLToPath(u)).toLowerCase() === INDEX_PATH.toLowerCase();
    } catch { return false; }
}
function registerIpcHandler(channel, handler) {
    ipcMain.handle(channel, async (event, ...args) => {
        if (!isTrustedIpc(event)) throw new Error(`IPC access denied: ${channel}`);
        return handler(event, ...args);
    });
}
function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1400, height: 850, minWidth: 1100, minHeight: 750,
        title: 'TempestCore', autoHideMenuBar: true, backgroundColor: '#101014',
        webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, allowRunningInsecureContent: false, webviewTag: false }
    });
    const win = mainWindow;
    // Remove the native Windows menu bar entirely; autoHideMenuBar alone still reveals it on Alt.
    win.removeMenu();
    win.webContents.on('will-navigate', (event, url) => {
        try { const u = new URL(url); if (u.protocol !== 'file:' || path.resolve(fileURLToPath(u)).toLowerCase() !== INDEX_PATH.toLowerCase()) event.preventDefault(); }
        catch { event.preventDefault(); }
    });
    win.webContents.on('will-redirect', event => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-attach-webview', event => event.preventDefault());
    win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    win.webContents.session.setPermissionCheckHandler(() => false);
    win.webContents.session.webRequest.onHeadersReceived((details, callback) => {
        const headers = { ...details.responseHeaders };
        if (details.url.startsWith('file://')) headers['Content-Security-Policy'] = [[
            "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: https://cdn.cloudflare.steamstatic.com https://cdn.jsdelivr.net https://raw.githubusercontent.com",
            "font-src 'self' data:", "connect-src 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'none'", "frame-src 'none'"
        ].join('; ')];
        callback({ responseHeaders: headers });
    });
    if (app.isPackaged) win.webContents.on('devtools-opened', () => win.webContents.closeDevTools());
    win.loadFile(INDEX_PATH);
    win.on('closed', () => { if (mainWindow === win) mainWindow = null; });
}
app.on('second-instance', () => { if (mainWindow && !mainWindow.isDestroyed()) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); } });

function queryRegistryValue(key, name) {
    return new Promise(resolve => execFile('reg.exe', ['query', key, '/v', name], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
        if (err || !stdout) return resolve(null);
        const m = stdout.match(new RegExp(`${name}\\s+REG_\\w+\\s+(.+)`, 'i')); resolve(m ? m[1].trim() : null);
    }));
}
async function findSteamRoots() {
    const candidates = [];
    for (const [key, name] of [['HKCU\\Software\\Valve\\Steam', 'SteamPath'], ['HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'], ['HKLM\\SOFTWARE\\Valve\\Steam', 'InstallPath']]) {
        const value = await queryRegistryValue(key, name); if (value) candidates.push(value.replace(/\//g, '\\'));
    }
    candidates.push(path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Steam'), path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Steam'), 'C:\\Steam', 'D:\\Steam');
    for (let c = 65; c <= 90; c++) { const d = `${String.fromCharCode(c)}:\\`; if (fs.existsSync(d)) candidates.push(path.join(d, 'Steam'), path.join(d, 'Games', 'Steam'), path.join(d, 'Program Files', 'Steam'), path.join(d, 'Program Files (x86)', 'Steam')); }
    return [...new Set(candidates.map(item => path.resolve(item)))].filter(p => fs.existsSync(path.join(p, 'steam.exe')));
}
function getSteamLibraries(roots) {
    const result = [];
    for (const root of roots) {
        result.push({ path: root, steamRoot: root });
        const file = path.join(root, 'steamapps', 'libraryfolders.vdf');
        try {
            const text = fs.readFileSync(file, 'utf8');
            for (const m of text.matchAll(/"path"\s+"((?:\\\\.|[^"])*)"/g)) {
                const p = path.resolve(m[1].replace(/\\\\/g, '\\').replace(/\\"/g, '"'));
                if (fs.existsSync(p)) result.push({ path: p, steamRoot: root });
            }
        } catch (e) { if (e.code !== 'ENOENT') console.error('Ошибка чтения библиотек Steam:', e); }
    }
    const unique = new Map(); for (const item of result) if (!unique.has(item.path.toLowerCase())) unique.set(item.path.toLowerCase(), item);
    return [...unique.values()];
}
async function findDotaInstallation() {
    const roots = await findSteamRoots();
    if (!roots.length) { dotaPath = steamPath = dotaManifestPath = null; return { success: false, message: 'Steam не найден.' }; }
    for (const lib of getSteamLibraries(roots)) {
        const candidate = path.join(lib.path, 'steamapps', 'common', 'dota 2 beta');
        const manifest = path.join(lib.path, 'steamapps', 'appmanifest_570.acf');
        if (fs.existsSync(path.join(candidate, 'game', 'bin', 'win64', 'dota2.exe')) && fs.existsSync(manifest)) {
            dotaPath = candidate; steamPath = lib.steamRoot; dotaManifestPath = manifest;
            return { success: true, path: candidate, steamPath, manifestPath: manifest };
        }
    }
    dotaPath = steamPath = dotaManifestPath = null;
    return { success: false, message: 'Dota 2 не найдена ни в одной библиотеке Steam.' };
}
registerIpcHandler('dota:find', findDotaInstallation);
registerIpcHandler('dota:openFolder', async () => {
    if (!dotaPath) throw new Error('Сначала найдите установленную Dota 2.');
    const folder = path.resolve(dotaPath);
    const stat = await fs.promises.stat(folder).catch(() => null);
    if (!stat?.isDirectory()) throw new Error('Папка Dota 2 не найдена. Повторите поиск игры.');
    const error = await shell.openPath(folder);
    if (error) throw new Error(`Не удалось открыть папку игры: ${error}`);
    return { success: true };
});
function getDotaClientVersion() {
    if (!dotaPath) return null;
    try { const s = fs.readFileSync(path.join(dotaPath, 'game', 'dota', 'steam.inf'), 'utf8'); const m = s.match(/^\s*ClientVersion\s*=\s*(\d+)\s*$/im); return m && Number.isSafeInteger(Number(m[1])) ? Number(m[1]) : null; }
    catch { return null; }
}
function getSteamBuildId() {
    if (!dotaManifestPath) return null;
    try { const m = fs.readFileSync(dotaManifestPath, 'utf8').match(/"buildid"\s+"(\d+)"/i); return m ? m[1] : null; } catch { return null; }
}
function extractVdfSection(source, sectionName) {
    const re = new RegExp('"' + sectionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"\\s*\\{', 'i');
    const match = re.exec(source);
    if (!match) return null;
    let depth = 1;
    let quoted = false;
    let escaped = false;
    const start = match.index + match[0].length;
    for (let i = start; i < source.length; i++) {
        const ch = source[i];
        if (quoted) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') quoted = false;
            continue;
        }
        if (ch === '"') quoted = true;
        else if (ch === '{') depth++;
        else if (ch === '}' && --depth === 0) return source.slice(start, i);
    }
    return null;
}
function getActiveDotaLanguage() {
    if (!dotaManifestPath) return null;
    try {
        const manifest = fs.readFileSync(dotaManifestPath, 'utf8');
        const appState = extractVdfSection(manifest, 'AppState');
        if (!appState) return null;
        const userConfig = extractVdfSection(appState, 'UserConfig');
        if (!userConfig) return null;
        const match = userConfig.match(/"language"\s+"([a-z0-9_]+)"/i);
        if (!match) return null;
        const language = match[1].toLowerCase();
        return Object.hasOwn(LANGUAGE_DIRECTORIES, language) ? language : null;
    } catch { return null; }
}
function resolveInstallDirectory(language) {
    if (!dotaPath) throw new Error('Сначала найдите установленную Dota 2.');
    if (typeof language !== 'string' || !Object.prototype.hasOwnProperty.call(LANGUAGE_DIRECTORIES, language)) throw new Error('Язык пакета не поддерживается.');
    const game = path.resolve(dotaPath, 'game'); const target = path.resolve(game, LANGUAGE_DIRECTORIES[language]);
    if (!isInsideDirectory(game, target) || target === game) throw new Error('Недопустимый путь установки.');
    return target;
}
async function assertSafeInstallDirectory(targetDirectory) {
    if (!dotaPath) throw new Error('Путь Dota 2 не определён.');
    const gameDirectory = path.resolve(dotaPath, 'game');
    const target = path.resolve(targetDirectory);
    if (!isInsideDirectory(gameDirectory, target) || target === gameDirectory) throw new Error('Путь установки выходит за пределы game.');
    const dotaStat = await fs.promises.lstat(dotaPath);
    const gameStat = await fs.promises.lstat(gameDirectory);
    const targetStat = await fs.promises.lstat(target);
    if (!dotaStat.isDirectory() || dotaStat.isSymbolicLink() || !gameStat.isDirectory() || gameStat.isSymbolicLink() || !targetStat.isDirectory() || targetStat.isSymbolicLink()) {
        throw new Error('Папка игры или языковая папка является ссылкой либо не является обычной директорией.');
    }
    const [realDota, realGame, realTarget] = await Promise.all([fs.promises.realpath(dotaPath), fs.promises.realpath(gameDirectory), fs.promises.realpath(target)]);
    if (realDota.toLowerCase() !== path.resolve(dotaPath).toLowerCase() || !isInsideDirectory(realGame, realTarget) || realTarget.toLowerCase() !== target.toLowerCase()) {
        throw new Error('Обнаружен перенаправленный путь установки (symlink/reparse point).');
    }
}
async function isDotaRunning() {
    if (process.platform !== 'win32') throw new Error('Проверка процесса Dota 2 поддерживается только в Windows.');
    try { const { stdout } = await execFilePromise('tasklist.exe', ['/FI', 'IMAGENAME eq dota2.exe', '/FO', 'CSV', '/NH'], { timeout: 5000 }); return /"dota2\.exe"/i.test(stdout); }
    catch { throw new Error('Не удалось проверить, запущена ли Dota 2. Операция отменена.'); }
}
function isSteamUpdatingDota() {
    if (!dotaManifestPath) return true;
    const apps = path.dirname(dotaManifestPath);
    if (fs.existsSync(path.join(apps, 'downloading', '570'))) return true;
    try {
        const text = fs.readFileSync(dotaManifestPath, 'utf8');
        const m = text.match(/"StateFlags"\s+"(\d+)"/i);
        // Блокируем все активные/приостановленные операции Steam, но не UpdateRequired (2).
        const activeUpdateFlags = 256 | 512 | 1024 | 2048 | 4096 | 65536 |
            131072 | 262144 | 524288 | 1048576 | 2097152 | 4194304 | 8388608;
        if (m && (Number(m[1]) & activeUpdateFlags)) return true;
    } catch { return true; }
    return false;
}
async function assertDotaCanBeModified() {
    if (await isDotaRunning()) throw new Error('Dota 2 сейчас запущена. Закройте игру перед изменением файлов.');
    if (isSteamUpdatingDota()) throw new Error('Steam сейчас загружает или обновляет Dota 2. Дождитесь завершения обновления.');
}

function getNvidiaInfo() {
    const now = Date.now();
    if (cachedNvidiaInfo && now - cachedNvidiaTimestamp < 3000) return Promise.resolve(cachedNvidiaInfo);
    if (cachedNvidiaFailedAt && now - cachedNvidiaFailedAt < 30000) return Promise.resolve(null);
    return new Promise(resolve => execFile('nvidia-smi', ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
        if (err || !stdout) { cachedNvidiaFailedAt = Date.now(); return resolve(null); }
        const v = stdout.trim().split(',').map(x => x.trim()); if (v.length < 5) { cachedNvidiaFailedAt = Date.now(); return resolve(null); }
        const num = x => Number.isFinite(Number(x)) ? Number(x) : null;
        cachedNvidiaInfo = { name: v[0], usage: num(v[1]), vramUsed: num(v[2]), vramTotal: num(v[3]), temperature: num(v[4]) };
        cachedNvidiaTimestamp = now; cachedNvidiaFailedAt = 0; resolve(cachedNvidiaInfo);
    }));
}
registerIpcHandler('system:getInfo', async () => {
    const [cpu, memory, load, gpu] = await Promise.all([si.cpu(), si.mem(), si.currentLoad(), getNvidiaInfo()]);
    return { cpuName: cpu.brand, cpuUsage: Number.isFinite(load.currentLoad) ? Math.round(load.currentLoad) : null,
        ramUsed: memory.used, ramTotal: memory.total, gpuName: gpu?.name ?? 'GPU не определён', gpuUsage: gpu?.usage ?? null,
        gpuTemperature: gpu?.temperature ?? null, vramUsed: gpu?.vramUsed ?? null, vramTotal: gpu?.vramTotal ?? null };
});

// PLAYER STATISTICS — OpenDota
const STEAM_ID64_BASE = 76561197960265728n;
const OPENDOTA_API = 'https://api.opendota.com/api';
const OPENDOTA_HOSTS = new Set(['api.opendota.com']);
const DOTA_HERO_IMAGE_HOSTS = new Set([
    'cdn.cloudflare.steamstatic.com',
    'cdn.steamstatic.com',
    'cdn.akamai.steamstatic.com'
]);
const STATISTICS_PROFILE_PATH = () => path.join(USER_DATA, 'statistics-profile.json');
let cachedDotaHeroes = null;
let cachedDotaHeroImages = null;
const HERO_PORTRAIT_DATA_CACHE = new Map();
const DOTA_ITEM_ICON_DATA_CACHE = new Map();
const DOTA_ITEM_DATA_HOSTS = new Set(['www.dota2.com']);
let cachedValveDotaItemsById = null;
let cachedValveDotaItemsAt = 0;
let cachedDotaHeroesAt = 0;

function parseSteamAccountId(input) {
    if (typeof input !== 'string' || input.length > 300) throw new Error('Введи SteamID64 или ссылку на числовой Steam-профиль.');
    let value = input.trim();
    if (/^https?:\/\//i.test(value)) {
        let url;
        try { url = new URL(value); } catch { throw new Error('Некорректная ссылка Steam.'); }
        if (!['steamcommunity.com', 'www.steamcommunity.com'].includes(url.hostname.toLowerCase())) throw new Error('Поддерживаются только ссылки steamcommunity.com/profiles/...');
        const match = url.pathname.match(/^\/profiles\/(\d{17})\/?$/);
        if (!match) throw new Error('Ссылка должна вести на числовой Steam-профиль (/profiles/...).');
        value = match[1];
    }
    if (!/^\d{17}$/.test(value)) throw new Error('SteamID64 должен состоять из 17 цифр.');
    const accountId = BigInt(value) - STEAM_ID64_BASE;
    if (accountId <= 0n || accountId > 4294967295n) throw new Error('Этот SteamID64 имеет некорректный диапазон.');
    return Number(accountId);
}
async function fetchOpenDotaJson(endpoint, maxBytes = 2 * 1024 * 1024) {
    const url = `${OPENDOTA_API}/${endpoint}`;
    const response = await fetchWithRedirects(url, {
        signal: AbortSignal.timeout(20000),
        headers: { Accept: 'application/json', 'User-Agent': 'TempestCore/0.2.0' }
    }, 2, OPENDOTA_HOSTS);
    if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 404) throw new Error('Профиль не найден в OpenDota. Проверь SteamID и публичность профиля.');
        if (response.status === 429) throw new Error('OpenDota временно ограничила запросы. Попробуй позже.');
        if (response.status === 522) throw new Error('OpenDota временно недоступна (HTTP 522): сервер не ответил на запрос. Подожди немного и повтори проверку.');
        throw new Error(`OpenDota вернула HTTP ${response.status}.`);
    }
    if (new URL(response.url).hostname !== 'api.opendota.com') throw new Error('Ответ получен с недоверенного сервера.');
    try { return JSON.parse((await readResponseLimited(response, maxBytes)).toString('utf8')); }
    catch (error) { if (error instanceof SyntaxError) throw new Error('OpenDota вернула некорректные данные.'); throw error; }
}
async function readStatisticsProfile() {
    try {
        const value = JSON.parse(await fs.promises.readFile(STATISTICS_PROFILE_PATH(), 'utf8'));
        if (!isPlainObject(value) || value.schema_version !== 1 || !Number.isSafeInteger(value.account_id) || value.account_id <= 0 || typeof value.steamid64 !== 'string') throw new Error('invalid profile');
        return value;
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw new Error('Не удалось прочитать сохранённый Steam-профиль.');
    }
}
registerIpcHandler('statistics:getProfile', async () => {
    const saved = await readStatisticsProfile();
    return { success: true, connected: Boolean(saved), profile: saved?.profile || null, steamid64: saved?.steamid64 || null };
});
registerIpcHandler('statistics:connect', async (_event, input) => {
    const accountId = parseSteamAccountId(input);
    const player = await fetchOpenDotaJson(`players/${accountId}`);
    if (!isPlainObject(player) || !isPlainObject(player.profile) || Number(player.profile.account_id) !== accountId) {
        throw new Error('OpenDota не смогла подтвердить этот профиль. Возможно, профиль закрыт или ещё не проиндексирован.');
    }
    const steamid64 = (STEAM_ID64_BASE + BigInt(accountId)).toString();
    const profile = {
        account_id: accountId,
        steamid64,
        personaname: typeof player.profile.personaname === 'string' ? player.profile.personaname.slice(0, 100) : 'Steam-пользователь',
        profileurl: typeof player.profile.profileurl === 'string' ? player.profile.profileurl : null,
        avatar: typeof player.profile.avatarfull === 'string' ? player.profile.avatarfull : null
    };
    await writeJsonAtomic(STATISTICS_PROFILE_PATH(), { schema_version: 1, account_id: accountId, steamid64, profile, connected_at: new Date().toISOString() });
    return { success: true, profile, steamid64 };
});
registerIpcHandler('statistics:disconnect', async () => {
    await fs.promises.rm(STATISTICS_PROFILE_PATH(), { force: true });
    return { success: true };
});
const STATISTICS_HISTORY_PAGE_SIZE = 20;
let cachedDotaItemsById = null, cachedDotaItemsByKey = null;
let cachedDotaAbilitiesById = null, cachedDotaAbilitiesByKey = null;
let cachedDotaConstantsAt = 0;

function cacheDotaHeroData(list) {
    if (!Array.isArray(list)) return;
    const names = Object.create(null);
    const images = Object.create(null);
    for (const hero of list) {
        if (!Number.isSafeInteger(hero?.id)) continue;
        names[hero.id] = String(hero.localized_name || hero.name || `Hero #${hero.id}`);

        // OpenDota heroStats supplies Valve's canonical relative portrait path.
        // Strip its optional cache-busting query and accept only the hero portrait directory.
        const imagePath = typeof hero.img === 'string' ? hero.img.split('?')[0] : '';
        if (/^\/apps\/dota2\/images\/dota_react\/heroes\/[a-z0-9_]+\.png$/i.test(imagePath)) {
            images[hero.id] = `https://cdn.cloudflare.steamstatic.com${imagePath}`;
        } else if (typeof hero.name === 'string') {
            // Keep a narrow fallback for API records where img is absent.
            const match = hero.name.match(/^npc_dota_hero_([a-z0-9_]+)$/);
            if (match) images[hero.id] = `https://cdn.cloudflare.steamstatic.com/apps/dota2/images/dota_react/heroes/${match[1]}.png`;
        }
    }
    cachedDotaHeroes = names;
    cachedDotaHeroImages = images;
    cachedDotaHeroesAt = Date.now();
}

async function fetchHeroPortraitData(imageUrl) {
    let url;
    try { url = new URL(imageUrl); } catch { return null; }
    if (url.protocol !== 'https:' || !DOTA_HERO_IMAGE_HOSTS.has(url.hostname) ||
        url.port || url.username || url.password ||
        !/^\/apps\/dota2\/images\/dota_react\/heroes\/[a-z0-9_]+\.png$/i.test(url.pathname)) return null;
    const cacheKey = url.href;
    if (HERO_PORTRAIT_DATA_CACHE.has(cacheKey)) return HERO_PORTRAIT_DATA_CACHE.get(cacheKey);
    const pending = (async () => {
        try {
            const response = await fetchWithRedirects(url.href, {
                signal: AbortSignal.timeout(15000),
                headers: { Accept: 'image/png', 'User-Agent': 'TempestCore/0.2.0' }
            }, 2, DOTA_HERO_IMAGE_HOSTS);
            if (!response.ok || !DOTA_HERO_IMAGE_HOSTS.has(new URL(response.url).hostname) ||
                !/^image\/png(?:;|$)/i.test(response.headers.get('content-type') || '')) {
                await response.body?.cancel().catch(() => {});
                return null;
            }
            const bytes = await readResponseLimited(response, 512 * 1024);
            const pngSignature = Buffer.from([137,80,78,71,13,10,26,10]);
            if (bytes.length < 32 || !bytes.subarray(0,8).equals(pngSignature)) return null;
            return `data:image/png;base64,${bytes.toString('base64')}`;
        } catch (error) {
            console.warn(`Не удалось загрузить портрет героя (${url.hostname}${url.pathname}):`, error?.message || error);
            return null;
        }
    })();
    HERO_PORTRAIT_DATA_CACHE.set(cacheKey, pending);
    const data = await pending;
    // Retry on a later refresh after temporary CDN/network failures.
    if (!data && HERO_PORTRAIT_DATA_CACHE.get(cacheKey) === pending) {
        HERO_PORTRAIT_DATA_CACHE.delete(cacheKey);
    }
    if (HERO_PORTRAIT_DATA_CACHE.size > 256) {
        const first = HERO_PORTRAIT_DATA_CACHE.keys().next().value;
        if (first !== undefined && first !== cacheKey) HERO_PORTRAIT_DATA_CACHE.delete(first);
    }
    return data;
}
async function attachStatisticsHeroPortraits(entries) {
    const list=Array.isArray(entries)?entries:[];
    const urls=[...new Set(list.map(entry=>entry?.heroImage).filter(Boolean))];
    const pairs=await Promise.all(urls.map(async url=>[url,await fetchHeroPortraitData(url)]));
    const byUrl=new Map(pairs);
    return list.map(entry=>{
        const {heroImage,...safeEntry}=entry;
        return {...safeEntry,heroPortrait:heroImage?byUrl.get(heroImage)||null:null};
    });
}


async function fetchDotaItemIconData(imagePaths) {
    const isSupportedItemImagePath = value => typeof value === 'string' && (
        /^\/apps\/dota2\/images\/dota_react\/items\/[a-z0-9_]+\.png$/i.test(value) ||
        /^\/apps\/dota2\/images\/items\/[a-z0-9_]+_(?:lg|md|eg)\.png$/i.test(value)
    );
    const paths = [...new Set((Array.isArray(imagePaths) ? imagePaths : [imagePaths]).filter(isSupportedItemImagePath))];
    if (!paths.length) return null;
    const urls = paths.map(imagePath => `https://cdn.cloudflare.steamstatic.com${imagePath}`);
    const cacheKey = urls.join('|');
    if (DOTA_ITEM_ICON_DATA_CACHE.has(cacheKey)) return DOTA_ITEM_ICON_DATA_CACHE.get(cacheKey);
    const pending = (async () => {
        for (const url of urls) {
            for (let attempt = 0; attempt < 2; attempt++) {
                try {
                    const response = await fetchWithRedirects(url, {
                        signal: AbortSignal.timeout(12000),
                        headers: { Accept: 'image/png,image/*;q=0.9,*/*;q=0.8', 'User-Agent': 'TempestCore/0.2.0' }
                    }, 2, DOTA_HERO_IMAGE_HOSTS);
                    if (new URL(response.url).hostname !== 'cdn.cloudflare.steamstatic.com' || !response.ok) {
                        const status = response.status;
                        await response.body?.cancel().catch(() => {});
                        if (status === 404 || status === 410 || (status < 500 && status !== 429) || attempt === 1) break;
                        continue;
                    }
                    const bytes = await readResponseLimited(response, 1024 * 1024);
                    const pngSignature = Buffer.from([137,80,78,71,13,10,26,10]);
                    if (bytes.length >= 32 && bytes.subarray(0,8).equals(pngSignature)) {
                        return `data:image/png;base64,${bytes.toString('base64')}`;
                    }
                    if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
                        return `data:image/jpeg;base64,${bytes.toString('base64')}`;
                    }
                    if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
                        return `data:image/webp;base64,${bytes.toString('base64')}`;
                    }
                    break;
                } catch (error) {
                    console.warn(`Не удалось загрузить иконку предмета из ${url} (попытка ${attempt + 1}/2):`, error?.message || error);
                    if (attempt === 1) break;
                }
            }
        }
        return null;
    })();
    DOTA_ITEM_ICON_DATA_CACHE.set(cacheKey, pending);
    const data = await pending;
    // Do not permanently cache failures: a later open can retry a temporary CDN error.
    if (!data && DOTA_ITEM_ICON_DATA_CACHE.get(cacheKey) === pending) DOTA_ITEM_ICON_DATA_CACHE.delete(cacheKey);
    if (data && DOTA_ITEM_ICON_DATA_CACHE.size > 512) {
        const first = DOTA_ITEM_ICON_DATA_CACHE.keys().next().value;
        if (first !== undefined && first !== cacheKey) DOTA_ITEM_ICON_DATA_CACHE.delete(first);
    }
    return data;
}
async function getValveDotaItemsById() {
    const cacheTtl = cachedValveDotaItemsById && Object.keys(cachedValveDotaItemsById).length === 0
        ? 2 * 60 * 1000 : 6 * 60 * 60 * 1000;
    if (cachedValveDotaItemsById && Date.now() - cachedValveDotaItemsAt < cacheTtl) {
        return cachedValveDotaItemsById;
    }
    const url = 'https://www.dota2.com/datafeed/itemlist?language=english';
    const response = await fetchWithRedirects(url, {
        signal: AbortSignal.timeout(15000),
        headers: { Accept: 'application/json', 'User-Agent': 'TempestCore/0.2.0' }
    }, 2, DOTA_ITEM_DATA_HOSTS);
    if (!response.ok || !DOTA_ITEM_DATA_HOSTS.has(new URL(response.url).hostname)) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Официальный каталог Dota 2 вернул HTTP ${response.status}.`);
    }
    let payload;
    try {
        payload = JSON.parse((await readResponseLimited(response, 4 * 1024 * 1024)).toString('utf8'));
    } catch (error) {
        if (error instanceof SyntaxError) throw new Error('Официальный каталог Dota 2 вернул некорректные данные.');
        throw error;
    }
    const source = payload?.result?.data?.itemabilities;
    if (!Array.isArray(source)) throw new Error('Официальный каталог Dota 2 не содержит список предметов.');
    const byId = Object.create(null);
    for (const item of source) {
        if (!isPlainObject(item)) continue;
        const id = Number(item.id);
        const rawName = typeof item.name === 'string' ? item.name : '';
        const key = rawName.replace(/^item_/, '');
        if (!Number.isSafeInteger(id) || id <= 0 || !/^[a-z0-9_]+$/i.test(key)) continue;
        byId[id] = {
            key,
            name: String(item.name_loc || item.name_english_loc || key.replace(/_/g, ' '))
        };
    }
    cachedValveDotaItemsById = byId;
    cachedValveDotaItemsAt = Date.now();
    return byId;
}

function mapStatisticsMatches(matches, heroNames, heroImages) {
    return matches.map(match => ({
        matchId: String(match.match_id || ''), playerSlot: Number(match.player_slot),
        hero: heroNames?.[match.hero_id] || `Герой #${match.hero_id}`,
        heroImage: heroImages?.[match.hero_id] || null,
        startTime: Number(match.start_time) || 0, duration: Number(match.duration) || 0,
        kills: Number(match.kills) || 0, deaths: Number(match.deaths) || 0, assists: Number(match.assists) || 0,
        gpm: Number(match.gold_per_min) || 0, xpm: Number(match.xp_per_min) || 0,
        won: typeof match.radiant_win === 'boolean' ? ((Number(match.player_slot) < 128) === match.radiant_win) : null
    }));
}
async function getStatisticsConstants() {
    if (cachedDotaItemsById && cachedDotaAbilitiesById && Date.now() - cachedDotaConstantsAt < 6 * 60 * 60 * 1000) {
        return { itemsById: cachedDotaItemsById, itemsByKey: cachedDotaItemsByKey, abilitiesById: cachedDotaAbilitiesById, abilitiesByKey: cachedDotaAbilitiesByKey };
    }
    const [itemsResult, abilitiesResult] = await Promise.allSettled([
        fetchOpenDotaJson('constants/items', 4 * 1024 * 1024),
        fetchOpenDotaJson('constants/abilities', 4 * 1024 * 1024)
    ]);
    const itemsById = Object.create(null), itemsByKey = Object.create(null);
    const abilitiesById = Object.create(null), abilitiesByKey = Object.create(null);
    const itemSource = itemsResult.status === 'fulfilled' && isPlainObject(itemsResult.value) ? itemsResult.value : {};
    const abilitySource = abilitiesResult.status === 'fulfilled' && isPlainObject(abilitiesResult.value) ? abilitiesResult.value : {};
    for (const [key, value] of Object.entries(itemSource)) {
        if (!isPlainObject(value)) continue;
        const entry = { key, name: String(value.dname || value.localized_name || key.replace(/_/g, ' ')), img: typeof value.img === 'string' ? value.img : null };
        itemsByKey[key] = entry;
        const id = Number(value.id);
        if (Number.isSafeInteger(id) && id > 0) itemsById[id] = entry;
    }
    for (const [key, value] of Object.entries(abilitySource)) {
        if (!isPlainObject(value)) continue;
        const entry = { key, name: String(value.dname || value.localized_name || key.replace(/_/g, ' ')) };
        abilitiesByKey[key] = entry;
        const id = Number(value.id);
        if (Number.isSafeInteger(id) && id > 0) abilitiesById[id] = entry;
    }
    cachedDotaItemsById = itemsById; cachedDotaItemsByKey = itemsByKey;
    cachedDotaAbilitiesById = abilitiesById; cachedDotaAbilitiesByKey = abilitiesByKey;
    cachedDotaConstantsAt = Date.now();
    return { itemsById, itemsByKey, abilitiesById, abilitiesByKey };
}

registerIpcHandler('statistics:getData', async () => {
    const saved = await readStatisticsProfile();
    if (!saved) return { success: true, connected: false };
    const id = saved.account_id;
    const [wl, heroes, matches, player] = await Promise.all([
        fetchOpenDotaJson(`players/${id}/wl?significant=1`),
        fetchOpenDotaJson(`players/${id}/heroes?significant=1`),
        fetchOpenDotaJson(`players/${id}/matches?limit=${STATISTICS_HISTORY_PAGE_SIZE}&offset=0&significant=0`),
        fetchOpenDotaJson(`players/${id}`)
    ]);
    if (!isPlainObject(wl) || !Array.isArray(heroes) || !Array.isArray(matches) || !isPlainObject(player)) {
        throw new Error('OpenDota вернула неполный набор статистики.');
    }
    let heroNames = cachedDotaHeroes;
    let heroImages = cachedDotaHeroImages;
    if (!heroNames || !heroImages || Date.now() - cachedDotaHeroesAt > 6 * 60 * 60 * 1000) {
        const list = await fetchOpenDotaJson('heroStats', 1024 * 1024);
        if (Array.isArray(list)) {
            cacheDotaHeroData(list);
            heroNames = cachedDotaHeroes;
            heroImages = cachedDotaHeroImages;
        }
    }
    const totalWins = Number(wl.win) || 0, totalLosses = Number(wl.lose) || 0;
    const topHeroesRaw = heroes.filter(hero => Number(hero.games) > 0).slice().sort((a,b) => (Number(b.games)||0) - (Number(a.games)||0)).slice(0, 3).map(hero => ({
        id: Number(hero.hero_id), name: heroNames?.[hero.hero_id] || `Герой #${hero.hero_id}`,
        heroImage: heroImages?.[hero.hero_id] || null,
        games: Number(hero.games) || 0, wins: Number(hero.win) || 0,
        winrate: Number(hero.games) > 0 ? Math.round(Number(hero.win) / Number(hero.games) * 1000) / 10 : 0
    }));
    const [topHeroes, recentMatches] = await Promise.all([
        attachStatisticsHeroPortraits(topHeroesRaw),
        attachStatisticsHeroPortraits(mapStatisticsMatches(matches, heroNames, heroImages))
    ]);
    return {
        success: true, connected: true, profile: saved.profile,
        totals: { wins: totalWins, losses: totalLosses, matches: totalWins + totalLosses,
            winrate: totalWins + totalLosses ? Math.round(totalWins / (totalWins + totalLosses) * 1000) / 10 : 0 },
        rankTier: Number(player.rank_tier) || 0, topHeroes, recentMatches,
        matchHistoryAvailable: matches.length > 0,
        hasMoreMatches: matches.length === STATISTICS_HISTORY_PAGE_SIZE
    };
});
registerIpcHandler('statistics:getMatches', async (_event, input) => {
    const saved = await readStatisticsProfile();
    if (!saved) return { success: false, connected: false, message: 'Сначала подключи Steam-профиль.' };
    const offset = Number.isSafeInteger(input?.offset) ? input.offset : 0;
    if (offset < 0 || offset > 1000000) throw new Error('Некорректная позиция в истории матчей.');
    const matches = await fetchOpenDotaJson(`players/${saved.account_id}/matches?limit=${STATISTICS_HISTORY_PAGE_SIZE}&offset=${offset}&significant=0`);
    if (!Array.isArray(matches)) throw new Error('OpenDota вернула некорректную историю матчей.');
    let heroNames = cachedDotaHeroes;
    let heroImages = cachedDotaHeroImages;
    if (!heroNames || !heroImages || Date.now() - cachedDotaHeroesAt > 6 * 60 * 60 * 1000) {
        const list = await fetchOpenDotaJson('heroStats', 1024 * 1024);
        if (Array.isArray(list)) {
            cacheDotaHeroData(list);
            heroNames = cachedDotaHeroes;
            heroImages = cachedDotaHeroImages;
        }
    }
    const mappedMatches = mapStatisticsMatches(matches, heroNames, heroImages);
    const hydratedMatches = await attachStatisticsHeroPortraits(mappedMatches);
    return { success: true, offset, matches: hydratedMatches, hasMoreMatches: matches.length === STATISTICS_HISTORY_PAGE_SIZE };
});
registerIpcHandler('statistics:getMatchDetails', async (_event, input) => {
    const saved = await readStatisticsProfile();
    if (!saved) throw new Error('Сначала подключи Steam-профиль.');
    const matchIdText = typeof input === 'string' ? input : String(input ?? '');
    if (!/^\d{1,15}$/.test(matchIdText)) throw new Error('Некорректный ID матча.');
    const matchId = Number(matchIdText);
    if (!Number.isSafeInteger(matchId) || matchId <= 0) throw new Error('Некорректный ID матча.');
    const match = await fetchOpenDotaJson(`matches/${matchId}`, 8 * 1024 * 1024);
    if (!isPlainObject(match) || !Array.isArray(match.players)) throw new Error('OpenDota не вернула подробности этого матча.');
    const player = match.players.find(entry => Number(entry.account_id) === saved.account_id);
    if (!player) throw new Error('OpenDota не вернула данные этого игрока для выбранного матча.');
    const [constants, officialItemsById] = await Promise.all([
        getStatisticsConstants(),
        getValveDotaItemsById().catch(error => {
            cachedValveDotaItemsById = Object.create(null);
            cachedValveDotaItemsAt = Date.now();
            console.warn('Не удалось обновить официальный каталог предметов Dota 2:', error?.message || error);
            return cachedValveDotaItemsById;
        })
    ]);
    const getItem = value => {
        const key = String(value || '');
        const numericId = Number(value);
        const entry = constants.itemsById[numericId] || constants.itemsByKey[key] || officialItemsById[numericId];
        if (!entry) return { name: numericId > 0 ? `Предмет #${value}` : key.replace(/_/g, ' '), iconPaths: [] };
        const itemKey = typeof entry.key === 'string' ? entry.key.toLowerCase() : key.replace(/^item_/, '').toLowerCase();
        const imagePaths = [];
        const rawImagePath = typeof entry.img === 'string' ? entry.img.split('?')[0] : '';
        if (
            /^\/apps\/dota2\/images\/dota_react\/items\/[a-z0-9_]+\.png$/i.test(rawImagePath) ||
            /^\/apps\/dota2\/images\/items\/[a-z0-9_]+_(?:lg|md|eg)\.png$/i.test(rawImagePath)
        ) imagePaths.push(rawImagePath);
        if (/^[a-z0-9_]+$/i.test(itemKey)) {
            // Try the modern React icon first, then Valve's legacy item icon variants.
            imagePaths.push(
                `/apps/dota2/images/dota_react/items/${itemKey}.png`,
                `/apps/dota2/images/items/${itemKey}_lg.png`,
                `/apps/dota2/images/items/${itemKey}_md.png`
            );
        }
        return { name: entry.name, iconPaths: [...new Set(imagePaths)] };
    };
    const itemEntries = [];
    for (let slot = 0; slot < 6; slot++) {
        const itemId = Number(player[`item_${slot}`]) || 0;
        if (itemId > 0) itemEntries.push({ slot: slot + 1, ...getItem(itemId) });
    }
    const finalItems = await Promise.all(itemEntries.map(async item => ({
        slot: item.slot,
        name: item.name,
        iconData: await fetchDotaItemIconData(item.iconPaths)
    })));
    const purchases = Array.isArray(player.purchase_log) ? player.purchase_log.slice(0, 200).map(entry => ({
        time: Number(entry.time) || 0, name: getItem(entry.key).name, charges: Number(entry.charges) || 0
    })) : [];
    const rawUpgrades = Array.isArray(player.ability_upgrades) && player.ability_upgrades.length
        ? player.ability_upgrades : Array.isArray(player.ability_upgrades_arr) ? player.ability_upgrades_arr : [];
    const abilities = rawUpgrades.map((upgrade, index) => {
        const abilityValue = isPlainObject(upgrade) ? (upgrade.ability ?? upgrade.ability_id ?? upgrade.id) : upgrade;
        const abilityKey = String(abilityValue ?? '');
        const abilityEntry = constants.abilitiesById[Number(abilityValue)] || constants.abilitiesByKey[abilityKey];
        return { level: Number(isPlainObject(upgrade) ? upgrade.level : 0) || index + 1,
            name: abilityEntry?.name || (abilityKey ? abilityKey.replace(/_/g, ' ') : 'Неизвестная способность') };
    });
    let heroName = `Герой #${Number(player.hero_id) || 0}`;
    if (cachedDotaHeroes?.[player.hero_id]) heroName = cachedDotaHeroes[player.hero_id];
    else {
        const list = await fetchOpenDotaJson('heroStats', 1024 * 1024).catch(() => []);
        if (Array.isArray(list)) {
            const hero = list.find(entry => Number(entry.id) === Number(player.hero_id));
            if (hero) heroName = String(hero.localized_name || hero.name || heroName);
            cacheDotaHeroData(list);
        }
    }
    return { success: true, matchId: String(matchId), hero: heroName, duration: Number(match.duration) || 0,
        startTime: Number(match.start_time) || 0, finalItems, purchases, abilities,
        hasPurchaseLog: purchases.length > 0, hasAbilityUpgrades: abilities.length > 0 };
});

function validateReleaseUrl(value, fileName) {
    if (typeof value !== 'string' || value.length > 2048) throw new Error('Некорректный URL пакета.');
    let u; try { u = new URL(value); } catch { throw new Error('Некорректный URL пакета.'); }
    const prefix = `/${RELEASE_OWNER}/${RELEASE_REPOSITORY}/releases/download/`; const seg = u.pathname.split('/');
    if (u.protocol !== 'https:' || u.hostname !== 'github.com' || u.port || u.username || u.password || u.search || u.hash || !u.pathname.startsWith(prefix) || seg.length !== 7 || seg[6] !== fileName || !/^[a-zA-Z0-9._-]{1,100}$/.test(seg[5])) throw new Error('URL пакета не соответствует официальному GitHub Releases.');
}
function validatePackagePart(part) {
    if (!isPlainObject(part) || Object.keys(part).some(k => !['file_name', 'url', 'size', 'sha256'].includes(k))) throw new Error('Некорректная часть пакета.');
    if (typeof part.file_name !== 'string' || !/^pak6[5-7]_(dir|[0-9]{3})\.vpk$/.test(part.file_name)) throw new Error('Недопустимое имя VPK-файла.');
    if (!Number.isSafeInteger(part.size) || part.size < 1 || part.size > PACKAGE_MAX_PART_SIZE) throw new Error('Недопустимый размер части пакета.');
    if (typeof part.sha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(part.sha256)) throw new Error('Некорректный SHA-256 части пакета.');
    validateReleaseUrl(part.url, part.file_name);
}
function validateVpkBundle(parts) {
    if (!Array.isArray(parts) || parts.length < 2 || parts.length > PACKAGE_MAX_PARTS) throw new Error('VPK-бандл должен содержать индекс и хотя бы один том данных.');
    const names = new Set(); for (const p of parts) { validatePackagePart(p); if (names.has(p.file_name)) throw new Error('Повторяющиеся файлы в VPK-бандле.'); names.add(p.file_name); }
    const dirs = parts.filter(p => /_dir\.vpk$/i.test(p.file_name)); if (dirs.length !== 1) throw new Error('VPK-бандл должен содержать ровно один индексный файл.');
    const slot = dirs[0].file_name.match(/^(pak6[5-7])_dir\.vpk$/i)[1].toLowerCase();
    const volumes = parts.filter(p => p !== dirs[0]).map(p => { const m = p.file_name.match(/^(pak6[5-7])_([0-9]{3})\.vpk$/i); if (!m || m[1].toLowerCase() !== slot) throw new Error('Части VPK-бандла относятся к разным слотам.'); return Number(m[2]); }).sort((a,b) => a-b);
    if (!volumes.length) throw new Error('В VPK-бандле отсутствует том данных.');
    for (let i=0;i<volumes.length;i++) if (volumes[i] !== i) throw new Error('В VPK-бандле отсутствует один из томов.');
    const total = parts.reduce((s,p) => s+p.size, 0); if (!Number.isSafeInteger(total) || total > PACKAGE_MAX_TOTAL_SIZE) throw new Error('Общий размер пакета превышает допустимый предел.');
    return { slot, totalSize: total };
}
function validateCatalog(c) {
    if (!isPlainObject(c) || Object.keys(c).some(k => !['schema_version','catalog_version','updated_at','packages'].includes(k))) throw new Error('Некорректная структура каталога.');
    if (c.schema_version !== 1 || typeof c.catalog_version !== 'string' || !c.catalog_version.length || c.catalog_version.length>40 || typeof c.updated_at !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(c.updated_at) || !Number.isFinite(Date.parse(c.updated_at + 'T00:00:00Z')) || new Date(c.updated_at + 'T00:00:00Z').toISOString().slice(0,10)!==c.updated_at || !Array.isArray(c.packages) || c.packages.length>200) throw new Error('Каталог не соответствует Manifest v1.');
    const ids = new Set();
    for (const p of c.packages) {
        const allowed = ['id','name','description','version','language','min_build_id','max_build_id','source','parts'];
        if (!isPlainObject(p) || Object.keys(p).some(k => !allowed.includes(k))) throw new Error('Некорректный пакет в каталоге.');
        if (typeof p.id!=='string' || !PACKAGE_ID_PATTERN.test(p.id) || isReservedWindowsName(p.id) || p.id.endsWith('.') || p.id.endsWith(' ') || ids.has(p.id) || typeof p.name!=='string' || !p.name.length || p.name.length>100 || typeof p.description!=='string' || !p.description.length || p.description.length>1000 || typeof p.version!=='string' || !p.version.length || p.version.length>40 || typeof p.language!=='string' || !Object.prototype.hasOwnProperty.call(LANGUAGE_DIRECTORIES,p.language) || !Number.isSafeInteger(p.min_build_id) || !Number.isSafeInteger(p.max_build_id) || p.min_build_id<1 || p.max_build_id<p.min_build_id || (p.source!==undefined && p.source!=='minify')) throw new Error('Пакет не соответствует Manifest v1.');
        ids.add(p.id); validateVpkBundle(p.parts);
    }
    return c;
}
async function fetchWithRedirects(initial, options={}, max=5, hosts=null) {
    let current = new URL(initial);
    for (let i=0;i<=max;i++) {
        if (current.protocol!=='https:' || current.username || current.password || current.port || (hosts && !hosts.has(current.hostname))) throw new Error('Недопустимый адрес сервера.');
        const response = await fetch(current.href,{...options,redirect:'manual'});
        if ([301,302,303,307,308].includes(response.status)) {
            const loc=response.headers.get('location'); if(!loc || i===max) throw new Error('Некорректное перенаправление сервера.');
            await response.body?.cancel().catch(()=>{});
            current=new URL(loc,current); continue;
        }
        return response;
    }
    throw new Error('Не удалось получить ответ сервера.');
}
async function readResponseLimited(response, max) {
    const header = response.headers.get('content-length');
    if (header !== null && (!Number.isFinite(Number(header)) || Number(header) < 0 || Number(header) > max)) throw new Error('Ответ сервера превышает допустимый размер.');
    if (!response.body) throw new Error('Сервер не передал содержимое ответа.');
    const chunks = []; let total = 0;
    for await (const chunk of Readable.fromWeb(response.body)) {
        total += chunk.length;
        if (total > max) { await response.body.cancel().catch(() => {}); throw new Error('Ответ сервера превышает допустимый размер.'); }
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, total);
}
async function loadCachedCatalog() { try { return validateCatalog(JSON.parse(await fs.promises.readFile(CATALOG_CACHE_PATH,'utf8'))); } catch { return null; } }
async function getCatalogInternal() {
    try {
        const r=await fetchWithRedirects(CATALOG_URL,{signal:AbortSignal.timeout(15000),headers:{Accept:'application/json','User-Agent':'TempestCore'}},5,new Set(['raw.githubusercontent.com']));
        if(!r.ok) throw new Error(`GitHub вернул HTTP ${r.status}.`);
        if(new URL(r.url).hostname!=='raw.githubusercontent.com') throw new Error('Каталог получен с недоверенного сервера.');
        let c; try { c=JSON.parse((await readResponseLimited(r,CATALOG_MAX_SIZE)).toString('utf8')); } catch(e) { if(e instanceof SyntaxError) throw new Error('GitHub вернул некорректный JSON.'); throw e; }
        validateCatalog(c);
        catalogMemory = c;
        let warning = null;
        try { await writeJsonAtomic(CATALOG_CACHE_PATH, c); }
        catch (cacheError) { warning = 'Каталог получен и проверен, но не удалось обновить локальный кэш.'; console.warn('Не удалось сохранить кэш каталога:', cacheError); }
        return { success: true, catalog: c, cached: false, warning };
    } catch(e) {
        console.error('Ошибка загрузки каталога:',e);
        const cached=await loadCachedCatalog();
        if (cached) { catalogMemory = cached; return {success:true,catalog:cached,cached:true,warning:'Используется сохранённая копия каталога.'}; }
        return {success:false,message:safeErrorMessage(e)};
    }
}
async function getCatalogForStatus() {
    if (catalogMemory) return { success: true, catalog: catalogMemory, cached: true };
    const cached = await loadCachedCatalog();
    if (cached) { catalogMemory = cached; return { success: true, catalog: cached, cached: true }; }
    return { success: false, message: 'Каталог ещё не загружен.' };
}
function catalogResponse(r) { return r.success ? {success:true,catalogVersion:r.catalog.catalog_version,updatedAt:r.catalog.updated_at,packages:r.catalog.packages,cached:r.cached,warning:r.warning||null} : r; }
registerIpcHandler('catalog:get',async()=>catalogResponse(await getCatalogInternal()));
registerIpcHandler('catalog:refresh',async()=>catalogResponse(await getCatalogInternal()));

async function downloadAndVerifyPart(part, tempPath) {
    const r=await fetchWithRedirects(part.url,{signal:AbortSignal.timeout(600000),headers:{'User-Agent':'TempestCore',Accept:'application/octet-stream','Accept-Encoding':'identity'}},5,ALLOWED_REDIRECT_HOSTS);
    if(!r.ok) throw new Error(`Ошибка загрузки ${part.file_name}: HTTP ${r.status}.`);
    if(!ALLOWED_REDIRECT_HOSTS.has(new URL(r.url).hostname)) throw new Error('Загрузка перенаправлена на недоверенный сервер.');
    const h=r.headers.get('content-length'); if(h!==null && Number(h)!==part.size) throw new Error(`Размер ${part.file_name} не совпадает с каталогом.`);
    if(!r.body) throw new Error('Сервер не передал содержимое файла.');
    const hash=crypto.createHash('sha256'); let size=0;
    const verify=new Transform({transform(chunk,_e,cb){size+=chunk.length;if(size>part.size)return cb(new Error('Размер файла превышает ожидаемый.'));hash.update(chunk);cb(null,chunk);}});
    await pipeline(Readable.fromWeb(r.body),verify,fs.createWriteStream(tempPath,{flags:'wx'}));
    if(size!==part.size || hash.digest('hex').toLowerCase()!==part.sha256.toLowerCase()) throw new Error(`Размер или SHA-256 файла ${part.file_name} не совпадает с каталогом.`);
}

function validateRegistryRecord(id, record) {
    validatePackageId(id);
    if (!isPlainObject(record) || record.packageId !== id || typeof record.language !== 'string' ||
        !Object.hasOwn(LANGUAGE_DIRECTORIES, record.language) || !Array.isArray(record.files) ||
        record.files.length < 2 || typeof record.slot !== 'string' || !/^pak6[5-7]$/.test(record.slot) ||
        typeof record.targetDirectory !== 'string' || !path.isAbsolute(record.targetDirectory) ||
        typeof record.backupDirectory !== 'string' || !path.isAbsolute(record.backupDirectory)) {
        throw new Error('Запись установки повреждена.');
    }
    if (record.clientVersion !== undefined && record.clientVersion !== null && (!Number.isSafeInteger(record.clientVersion) || record.clientVersion < 1)) throw new Error('ClientVersion в реестре повреждён.');
    if (record.buildId !== undefined && record.buildId !== null && (typeof record.buildId !== 'string' || !/^\d{1,20}$/.test(record.buildId))) throw new Error('BuildID в реестре повреждён.');
    const expectedTarget = path.resolve(resolveInstallDirectory(record.language));
    if (path.resolve(record.targetDirectory).toLowerCase() !== expectedTarget.toLowerCase()) throw new Error('Путь в реестре не совпадает с папкой языка Dota 2.');
    const backupRoot = path.resolve(USER_DATA, 'backups', id);
    if (!isInsideDirectory(backupRoot, path.resolve(record.backupDirectory)) || path.resolve(record.backupDirectory) === backupRoot) throw new Error('Путь резервной копии в реестре недопустим.');
    const seen = new Set();
    for (const file of record.files) {
        if (!isPlainObject(file) || typeof file.fileName !== 'string' || !/^pak6[5-7]_(dir|[0-9]{3})\.vpk$/.test(file.fileName) ||
            seen.has(file.fileName) || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(file.sha256)) throw new Error('Список файлов в реестре повреждён.');
        seen.add(file.fileName);
        if (file.originalBackup !== null && file.originalBackup !== undefined) {
            if (typeof file.originalBackup !== 'string' || !isInsideDirectory(record.backupDirectory, path.resolve(file.originalBackup)) ||
                path.resolve(file.originalBackup) === path.resolve(record.backupDirectory) || typeof file.originalSha256 !== 'string' ||
                !/^[a-f0-9]{64}$/i.test(file.originalSha256)) throw new Error('Путь или контрольная сумма резервной копии недопустимы.');
        }
    }
    const indexes = [...seen].filter(name => /_dir\.vpk$/i.test(name));
    if (indexes.length !== 1 || indexes[0].slice(0, 5).toLowerCase() !== record.slot.toLowerCase()) {
        throw new Error('VPK-слот в реестре не совпадает с файлами пакета.');
    }
    const slotRegex = new RegExp(`^${record.slot}_(dir|[0-9]{3})\\.vpk$`, 'i');
    const volumes = new Set();
    for (const name of seen) {
        if (!slotRegex.test(name)) throw new Error('Файл в реестре не соответствует VPK-слоту пакета.');
        const m = name.match(/_(dir|([0-9]{3}))\.vpk$/i);
        if (m && m[2] !== undefined) volumes.add(Number(m[2]));
    }
    if (volumes.size === 0) throw new Error('В VPK-bundle реестра отсутствует том данных.');
    const maxVolume = Math.max(...volumes);
    for (let i = 0; i <= maxVolume; i++) if (!volumes.has(i)) throw new Error('В VPK-bundle реестра отсутствует один из томов.');
}
async function getPackageStatus(pkg) {
    validatePackageId(pkg.id);
    const registry = await readInstallRegistry();
    if (!Object.hasOwn(registry.packages, pkg.id)) return { status: 'not_installed', installed: false, message: 'Не установлен' };
    const record = registry.packages[pkg.id];
    validateRegistryRecord(pkg.id, record);
    const catalogMismatch = record.packageVersion !== pkg.version || record.language !== pkg.language || record.files.length !== pkg.parts.length ||
        pkg.parts.some(part => !record.files.some(file => file.fileName === part.file_name && file.sha256.toLowerCase() === part.sha256.toLowerCase()));
    const currentVersion = getDotaClientVersion();
    const legacy = !Number.isSafeInteger(record.clientVersion);
    const stale = !legacy && (currentVersion === null || record.clientVersion !== currentVersion);
    let matching = 0, missing = 0, modified = 0;
    for (const file of record.files) {
        const filePath = path.join(record.targetDirectory, file.fileName);
        try {
            const stat = await fs.promises.lstat(filePath);
            if (!stat.isFile() || stat.isSymbolicLink()) { modified++; continue; }
            const hash = await sha256File(filePath);
            if (hash.toLowerCase() === file.sha256.toLowerCase()) matching++; else modified++;
        } catch (error) {
            if (error.code === 'ENOENT') missing++; else throw error;
        }
    }
    if (matching === record.files.length) {
        if (legacy) return { status: 'legacy_installed', installed: true, message: 'Установлено (старая запись без версии Dota)', matching, missing, modified };
        if (stale) return { status: 'stale', installed: false, message: currentVersion === null ? `Не удалось определить текущую ClientVersion; пакет установлен для ${record.clientVersion}.` : `Пакет установлен для ClientVersion ${record.clientVersion}; текущая версия ${currentVersion}.`, matching, missing, modified };
        if (catalogMismatch) return { status: 'catalog_mismatch', installed: false, message: 'Установленная версия отличается от текущего каталога, но файлы целы.', matching, missing, modified };
        return { status: 'installed', installed: true, message: 'Установлено', matching, missing, modified };
    }
    if (matching === 0 && missing === record.files.length) return { status: legacy ? 'legacy_missing' : (stale ? 'stale_missing' : 'missing'), installed: false, message: legacy ? 'Файлы отсутствуют (старая запись)' : 'Файлы отсутствуют', matching, missing, modified };
    if (legacy || stale) return { status: legacy ? 'legacy_review' : 'stale_review', installed: false, message: legacy ? 'Старая установка: часть файлов отсутствует или отличается; удаление будет безопасным.' : 'Версия Dota изменилась: часть файлов отсутствует или отличается; удаление будет безопасным.', matching, missing, modified };
    if (modified > 0) return { status: 'modified_review', installed: false, message: 'Часть файлов изменена; при удалении они будут оставлены без изменений.', matching, missing, modified };
    if (catalogMismatch) return { status: 'catalog_mismatch_partial', installed: false, message: 'Установленная версия отличается от текущего каталога; установка неполная.', matching, missing, modified };
    return { status: 'partial', installed: false, message: 'Установлено частично', matching, missing, modified };
}
registerIpcHandler('package:status',async(_e,id)=>{try{validatePackageId(id);if(!dotaPath){const f=await findDotaInstallation();if(!f.success)throw new Error(f.message);}const c=await getCatalogForStatus();if(!c.success)throw new Error(c.message);const p=c.catalog.packages.find(x=>x.id===id);if(!p)throw new Error('Пакет не найден в каталоге.');return {success:true,packageId:id,...await getPackageStatus(p)};}catch(e){return {success:false,message:safeErrorMessage(e)};}});

async function writeJournal(file,data){await writeJsonAtomic(file,data);}
async function listPendingJournals() {
    const dir = path.join(USER_DATA, 'transactions');
    let names;
    try { names = await fs.promises.readdir(dir); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const pending = [];
    for (const name of names) {
        if (!name.toLowerCase().endsWith('.json')) continue;
        try {
            const journal = JSON.parse(await fs.promises.readFile(path.join(dir, name), 'utf8'));
            const terminal = isPlainObject(journal) &&
                ['committed','rolled_back','recovered','removed','stale_recovered','remove_rolled_back'].includes(journal.status);
            if (!terminal) pending.push(name);
        } catch {
            // Повреждённый журнал может описывать незавершённое изменение файлов.
            pending.push(name);
        }
    }
    return pending;
}
async function ensureNoPendingTransactions() {
    const pending = await listPendingJournals();
    if (!pending.length) return;
    await recoverTransactions();
    const still = await listPendingJournals();
    if (still.length) throw new Error('Есть незавершённые операции восстановления. Закройте Dota 2 и перезапустите TempestCore.');
}
function validateJournalFiles(journal) {
    if (!Array.isArray(journal.files)) throw new Error('В журнале отсутствует список файлов.');
    const seen = new Set();
    for (const file of journal.files) {
        if (!isPlainObject(file) || typeof file.fileName !== 'string' || !/^pak6[5-7]_(dir|[0-9]{3})\.vpk$/.test(file.fileName)) {
            throw new Error('Недопустимое имя файла в журнале.');
        }
        if (seen.has(file.fileName)) throw new Error('Повторяющиеся файлы в журнале.');
        seen.add(file.fileName);
        if (file.sha256 !== undefined && file.sha256 !== null && (typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(file.sha256))) {
            throw new Error('Некорректный SHA-256 файла в журнале.');
        }
        if (file.packageSha256 !== undefined && file.packageSha256 !== null && (typeof file.packageSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(file.packageSha256))) {
            throw new Error('Некорректный packageSha256 в журнале.');
        }
        if (file.originalSha256 !== undefined && file.originalSha256 !== null && (typeof file.originalSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(file.originalSha256))) {
            throw new Error('Некорректный originalSha256 в журнале.');
        }
        if (file.originalBackup !== undefined && file.originalBackup !== null && typeof file.originalBackup !== 'string') {
            throw new Error('Некорректный originalBackup в журнале.');
        }
    }
    const dirs = [...seen].filter(name => /_dir\.vpk$/i.test(name));
    if (dirs.length !== 1) throw new Error('В журнале должен быть ровно один VPK-индекс.');
}
async function resolveSafeBackupDir(candidate, packageId) {
    if (typeof candidate !== 'string') return null;
    const backupRoot = path.resolve(USER_DATA, 'backups', packageId);
    const dir = path.resolve(candidate);
    if (!isInsideDirectory(backupRoot, dir) || dir.toLowerCase() === backupRoot.toLowerCase()) return null;
    const rel = path.relative(backupRoot, dir);
    if (!rel || rel === '.' || rel.includes(path.sep)) return null;
    try {
        const stat = await fs.promises.lstat(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
        const realBackupRoot = await fs.promises.realpath(backupRoot).catch(() => null);
        if (!realBackupRoot) return null;
        const realDir = await fs.promises.realpath(dir);
        if (!isInsideDirectory(realBackupRoot, realDir)) return null;
        if (realDir.toLowerCase() !== dir.toLowerCase()) return null;
        return dir;
    } catch { return null; }
}
async function recoverStaleJournal(journal, journalPath, currentVersion, expectedTarget, rollbackDirectory) {
    const backupCandidates = new Set();
    if (typeof journal.backupDirectory === 'string') backupCandidates.add(journal.backupDirectory);
    for (const file of journal.files) {
        if (isPlainObject(file) && typeof file.originalBackup === 'string') {
            backupCandidates.add(path.dirname(file.originalBackup));
        }
    }
    const backupDirs = [];
    for (const candidate of backupCandidates) {
        const safe = await resolveSafeBackupDir(candidate, journal.packageId);
        if (safe) backupDirs.push(safe);
    }
    let preserveBackupDirs = false;

    if (journal.operationType === 'install') {
        for (const file of [...journal.files].reverse()) {
            const finalPath = path.join(expectedTarget, file.fileName);
            const rollbackPath = rollbackDirectory ? path.join(rollbackDirectory, file.fileName) : null;
            let rollbackExists = false;
            if (rollbackPath) {
                try {
                    const stat = await fs.promises.lstat(rollbackPath);
                    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Rollback ${file.fileName} is not a regular file.`);
                    if (typeof file.originalSha256 !== 'string' ||
                        (await sha256File(rollbackPath)).toLowerCase() !== file.originalSha256.toLowerCase()) {
                        throw new Error(`Rollback original ${file.fileName} failed hash verification.`);
                    }
                    rollbackExists = true;
                } catch (error) { if (error.code !== 'ENOENT') throw error; }
            }
            let finalExists = false;
            let finalHash = null;
            try {
                const stat = await fs.promises.lstat(finalPath);
                if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Target ${file.fileName} is not a regular file.`);
                finalExists = true;
                finalHash = (await sha256File(finalPath)).toLowerCase();
            } catch (error) { if (error.code !== 'ENOENT') throw error; }

            if (rollbackExists) {
                if (finalExists) {
                    if (typeof file.sha256 === 'string' && finalHash === file.sha256.toLowerCase() &&
                        (file.newMoved === true || file.oldMoved === true)) {
                        await fs.promises.rm(finalPath, { force: true });
                    } else {
                        throw new Error(`Target ${file.fileName} is occupied by an unknown file; original rollback is preserved.`);
                    }
                }
                await fs.promises.rename(rollbackPath, finalPath);
                continue;
            }

            if (finalExists && typeof file.originalSha256 === 'string' &&
                finalHash === file.originalSha256.toLowerCase()) {
                continue;
            }
            if (file.oldMoved === true) {
                throw new Error(`Missing rollback original for ${file.fileName}; recovery stopped to prevent data loss.`);
            }
            if (finalExists && file.existed === false && typeof file.sha256 === 'string' &&
                finalHash === file.sha256.toLowerCase()) {
                await fs.promises.rm(finalPath, { force: true });
            } else if (finalExists && file.newMoved === true) {
                throw new Error(`Target ${file.fileName} cannot be safely identified; file was preserved.`);
            }
        }
        const registry = await readInstallRegistry();
        if (Object.hasOwn(registry.packages, journal.packageId) && registry.packages[journal.packageId]?.transactionId === journal.id) {
            delete registry.packages[journal.packageId];
            await saveInstallRegistry(registry);
        }
    } else if (journal.operationType === 'remove') {
        const restoreOriginals = journal.restoreOriginals === true;
        const verifyAndPreserveOriginalBackup = async file => {
            if (!restoreOriginals || typeof file.originalBackup !== 'string') return;
            const backupPath = path.resolve(file.originalBackup);
            const backupParent = path.dirname(backupPath);
            if (path.basename(backupPath).toLowerCase() !== file.fileName.toLowerCase() ||
                !backupDirs.some(dir => dir.toLowerCase() === backupParent.toLowerCase())) {
                throw new Error(`Original backup path for ${file.fileName} is invalid.`);
            }
            const stat = await fs.promises.lstat(backupPath);
            if (!stat.isFile() || stat.isSymbolicLink() ||
                typeof file.originalSha256 !== 'string' ||
                (await sha256File(backupPath)).toLowerCase() !== file.originalSha256.toLowerCase()) {
                throw new Error(`Original backup for ${file.fileName} failed hash verification.`);
            }
            preserveBackupDirs = true;
        };
        for (const file of [...journal.files].reverse()) {
            const finalPath = path.join(expectedTarget, file.fileName);
            let exists = false;
            let currentHash = null;
            try {
                const stat = await fs.promises.lstat(finalPath);
                if (stat.isFile() && !stat.isSymbolicLink()) {
                    exists = true;
                    currentHash = (await sha256File(finalPath)).toLowerCase();
                } else {
                    await verifyAndPreserveOriginalBackup(file);
                    continue;
                }
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
            if (!exists) {
                await verifyAndPreserveOriginalBackup(file);
                continue;
            }
            if (restoreOriginals && typeof file.originalSha256 === 'string' &&
                currentHash === file.originalSha256.toLowerCase()) {
                // Файл уже является оригиналом (в том числе если его хеш совпал с packageSha256).
                continue;
            }
            if (typeof file.packageSha256 === 'string' && currentHash === file.packageSha256.toLowerCase()) {
                await fs.promises.rm(finalPath, { force: true });
                await verifyAndPreserveOriginalBackup(file);
                continue;
            }
            // Неизвестный или изменённый файл сохраняем без изменений вместе с проверенным backup.
            await verifyAndPreserveOriginalBackup(file);
        }
        const registry = await readInstallRegistry();
        const currentRecord = registry.packages[journal.packageId];
        const backedUpRecord = journal.registryBackup?.packages?.[journal.packageId];
        if (currentRecord && backedUpRecord &&
            JSON.stringify(currentRecord) === JSON.stringify(backedUpRecord)) {
            delete registry.packages[journal.packageId];
            await saveInstallRegistry(registry);
        }
    } else {
        throw new Error('Неизвестный тип транзакции для stale-recovery.');
    }

    // Фиксация результата до очистки данных, нужных для восстановления.
    journal.status = 'stale_recovered';
    journal.recoveredAt = new Date().toISOString();
    journal.recoveryNote = `ClientVersion изменилась (было ${journal.clientVersion}, стало ${currentVersion}); старые бэкапы не применялись.`;
    if (journal.operationType === 'remove' && preserveBackupDirs) {
        journal.recoveryNote += ' Проверенные исходные резервные копии сохранены, поскольку их нельзя безопасно применить к новой версии Dota 2.';
    }
    await writeJournal(journalPath, journal);

    // Best-effort очистка после надёжной фиксации.
    if (rollbackDirectory) await fs.promises.rm(rollbackDirectory, { recursive: true, force: true }).catch(() => {});
    const expectedStaging = path.join(expectedTarget, `.tempest-staging-${journal.id}`);
    await fs.promises.rm(expectedStaging, { recursive: true, force: true }).catch(() => {});
    if (journal.operationType !== 'remove' || !preserveBackupDirs) {
        for (const dir of backupDirs) {
            await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
        }
    }
}
async function recoverTransactions() {
    const dir = path.join(USER_DATA, 'transactions');
    let names;
    try { names = await fs.promises.readdir(dir); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (!dotaPath || !dotaManifestPath || getDotaClientVersion() === null) {
        console.warn('Recovery отложен: Dota 2 или её ClientVersion не обнаружены.');
        return;
    }
    try { await assertDotaCanBeModified(); }
    catch (error) { console.warn('Recovery отложен: Dota 2 запущена или Steam обновляет игру.', error.message); return; }
    const currentVersion = getDotaClientVersion();
    for (const name of names) {
        if (!/^[0-9a-f-]{36}\.json$/i.test(name)) continue;
        const journalPath = path.join(dir, name);
        let journal;
        try { journal = JSON.parse(await fs.promises.readFile(journalPath, 'utf8')); }
        catch (error) { throw new Error(`Повреждён журнал транзакции ${name}; автоматические операции заблокированы.`, { cause: error }); }
        if (!isPlainObject(journal) || !['downloading', 'verified', 'installing', 'removing', 'rollback_failed'].includes(journal.status)) continue;
        try {
            if (!JOURNAL_ID_PATTERN.test(String(journal.id || '')) || `${journal.id}.json`.toLowerCase() !== name.toLowerCase()) throw new Error('Некорректный ID журнала.');
            validatePackageId(journal.packageId);
            if (typeof journal.language !== 'string' || !Object.hasOwn(LANGUAGE_DIRECTORIES, journal.language)) throw new Error('Язык в журнале недопустим.');
            const expectedTarget = path.resolve(resolveInstallDirectory(journal.language));
            if (typeof journal.targetDirectory !== 'string' || path.resolve(journal.targetDirectory).toLowerCase() !== expectedTarget.toLowerCase()) throw new Error('Путь журнала не совпадает с текущей папкой языка Dota 2.');
            await assertSafeInstallDirectory(expectedTarget);
            validateJournalFiles(journal);

            let rollbackDirectory = null;
            if (['installing', 'removing', 'rollback_failed'].includes(journal.status)) {
                if (typeof journal.rollbackDirectory !== 'string') throw new Error('В журнале отсутствует rollbackDirectory.');
                rollbackDirectory = path.resolve(journal.rollbackDirectory);
                const expectedRollbackName = journal.operationType === 'remove' ? `.tempest-remove-rollback-${journal.id}` : `.tempest-rollback-${journal.id}`;
                if (!isInsideDirectory(expectedTarget, rollbackDirectory) ||
                    path.dirname(rollbackDirectory).toLowerCase() !== expectedTarget.toLowerCase() ||
                    path.basename(rollbackDirectory).toLowerCase() !== expectedRollbackName.toLowerCase()) {
                    throw new Error('Папка rollback в журнале недопустима.');
                }
                try {
                    const stat = await fs.promises.lstat(rollbackDirectory);
                    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Папка rollback является ссылкой или не является каталогом.');
                    const realRollback = await fs.promises.realpath(rollbackDirectory);
                    const realTarget = await fs.promises.realpath(expectedTarget);
                    if (!isInsideDirectory(realTarget, realRollback) || realRollback.toLowerCase() !== rollbackDirectory.toLowerCase()) {
                        throw new Error('Обнаружен перенаправленный путь rollback (symlink/reparse point).');
                    }
                } catch (error) { if (error.code !== 'ENOENT') throw error; }
            }

            if (journal.status === 'downloading' || journal.status === 'verified') {
                if (journal.operationType !== 'install') throw new Error('Неверный тип раннего журнала установки.');
                const downloads = path.resolve(USER_DATA, 'downloads');
                const prefix = `${journal.id}-`;
                const entries = await fs.promises.readdir(downloads).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error));
                for (const entry of entries) if (entry.startsWith(prefix) && entry.endsWith('.part')) await fs.promises.rm(path.join(downloads, entry), { force: true });
                const expectedStaging = path.join(expectedTarget, `.tempest-staging-${journal.id}`);
                const expectedRollback = path.join(expectedTarget, `.tempest-rollback-${journal.id}`);
                if (journal.stagingDirectory && path.resolve(journal.stagingDirectory).toLowerCase() !== expectedStaging.toLowerCase()) throw new Error('Недопустимый staging path в журнале.');
                if (journal.rollbackDirectory && path.resolve(journal.rollbackDirectory).toLowerCase() !== expectedRollback.toLowerCase()) throw new Error('Недопустимый rollback path в журнале.');
                await fs.promises.rm(expectedStaging, { recursive: true, force: true });
                await fs.promises.rm(expectedRollback, { recursive: true, force: true });
                if (typeof journal.backupDirectory === 'string') {
                    const safe = await resolveSafeBackupDir(journal.backupDirectory, journal.packageId);
                    if (safe) await fs.promises.rm(safe, { recursive: true, force: true }).catch(() => {});
                }
                journal.status = 'rolled_back'; journal.recoveredAt = new Date().toISOString();
                await writeJournal(journalPath, journal);
                continue;
            }

            if (!Number.isSafeInteger(journal.clientVersion) || journal.clientVersion !== currentVersion) {
                await recoverStaleJournal(journal, journalPath, currentVersion, expectedTarget, rollbackDirectory);
                continue;
            }

            if (!rollbackDirectory) throw new Error('Отсутствует rollbackDirectory для recovery.');

            if (journal.operationType === 'install' || journal.status === 'installing') {
                for (const file of [...journal.files].reverse()) {
                    const finalPath = path.join(expectedTarget, file.fileName);
                    const rollbackPath = path.join(rollbackDirectory, file.fileName);
                    let rollbackExists = false;
                    try { const stat = await fs.promises.lstat(rollbackPath); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Rollback-файл не является обычным файлом.'); rollbackExists = true; }
                    catch (error) { if (error.code !== 'ENOENT') throw error; }
                    if (rollbackExists) {
                        try {
                            const stat = await fs.promises.lstat(finalPath);
                            if (!stat.isFile() || stat.isSymbolicLink() || typeof file.sha256 !== 'string' || (await sha256File(finalPath)).toLowerCase() !== file.sha256.toLowerCase()) throw new Error(`Файл ${file.fileName} изменён извне; recovery остановлен.`);
                            await fs.promises.rm(finalPath, { force: true });
                        } catch (error) { if (error.code !== 'ENOENT') throw error; }
                        await fs.promises.rename(rollbackPath, finalPath);
                    } else if (file.existed === false) {
                        try {
                            const stat = await fs.promises.lstat(finalPath);
                            if (stat.isFile() && !stat.isSymbolicLink() && typeof file.sha256 === 'string' && (await sha256File(finalPath)).toLowerCase() === file.sha256.toLowerCase()) await fs.promises.rm(finalPath, { force: true });
                        } catch (error) { if (error.code !== 'ENOENT') throw error; }
                    } else if (file.oldMoved === true) {
                        throw new Error(`Не найден rollback исходного ${file.fileName}; резервная копия не будет применена автоматически.`);
                    }
                }
                const registry = await readInstallRegistry();
                if (Object.hasOwn(registry.packages, journal.packageId) && registry.packages[journal.packageId]?.transactionId === journal.id) {
                    delete registry.packages[journal.packageId];
                    await saveInstallRegistry(registry);
                }
                journal.status = 'recovered'; journal.recoveredAt = new Date().toISOString();
                await writeJournal(journalPath, journal);
                await fs.promises.rm(rollbackDirectory, { recursive: true, force: true }).catch(() => {});
                const expectedStaging = path.join(expectedTarget, `.tempest-staging-${journal.id}`);
                await fs.promises.rm(expectedStaging, { recursive: true, force: true }).catch(() => {});
                if (typeof journal.backupDirectory === 'string') {
                    const safe = await resolveSafeBackupDir(journal.backupDirectory, journal.packageId);
                    if (safe) await fs.promises.rm(safe, { recursive: true, force: true }).catch(() => {});
                }
            } else if (journal.operationType === 'remove') {
                const restoreOriginals = journal.restoreOriginals === true;
                for (const file of [...journal.files].reverse()) {
                    const finalPath = path.join(expectedTarget, file.fileName);
                    const rollbackPath = path.join(rollbackDirectory, file.fileName);
                    let rollbackExists = false;
                    try { const stat = await fs.promises.lstat(rollbackPath); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Rollback-файл не является обычным файлом.'); rollbackExists = true; }
                    catch (error) { if (error.code !== 'ENOENT') throw error; }
                    if (rollbackExists) {
                        try {
                            const stat = await fs.promises.lstat(finalPath);
                            if (stat.isFile() && !stat.isSymbolicLink()) {
                                if (restoreOriginals) {
                                    if (typeof file.originalSha256 !== 'string' || (await sha256File(finalPath)).toLowerCase() !== file.originalSha256.toLowerCase()) throw new Error(`Путь ${file.fileName} занят неизвестным или изменённым файлом; recovery остановлен.`);
                                    await fs.promises.rm(finalPath, { force: true });
                                } else {
                                    if (typeof file.packageSha256 === 'string' && (await sha256File(finalPath)).toLowerCase() === file.packageSha256.toLowerCase()) {
                                        await fs.promises.rm(finalPath, { force: true });
                                    } else {
                                        throw new Error(`Путь ${file.fileName} занят файлом, не совпадающим с нашим; recovery остановлен.`);
                                    }
                                }
                            }
                        } catch (error) { if (error.code !== 'ENOENT') throw error; }
                        await fs.promises.rename(rollbackPath, finalPath);
                    } else if (file.restoredBackup === true ||
                        (file.hadCurrent === false && file.hadBackup === true)) {
                        // Учитываем и crash window между копированием backup и записью restoredBackup в журнал.
                        let stat;
                        try { stat = await fs.promises.lstat(finalPath); }
                        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
                        if (!stat.isFile() || stat.isSymbolicLink() ||
                            typeof file.originalSha256 !== 'string' ||
                            (await sha256File(finalPath)).toLowerCase() !== file.originalSha256.toLowerCase()) {
                            throw new Error(`Восстановленный backup ${file.fileName} изменён или подменён; recovery остановлен.`);
                        }
                        await fs.promises.rm(finalPath, { force: true });
                    }
                }
                if (isPlainObject(journal.registryBackup) && journal.registryBackup.schema_version === 1 && isPlainObject(journal.registryBackup.packages)) {
                    const current = await readInstallRegistry();
                    const backupRecord = journal.registryBackup.packages[journal.packageId];
                    if (backupRecord && !Object.hasOwn(current.packages, journal.packageId)) {
                        validatePackageId(journal.packageId);
                        current.packages[journal.packageId] = backupRecord;
                        await saveInstallRegistry(current);
                    }
                }
                journal.status = 'recovered'; journal.recoveredAt = new Date().toISOString();
                await writeJournal(journalPath, journal);
                await fs.promises.rm(rollbackDirectory, { recursive: true, force: true }).catch(() => {});
            } else {
                throw new Error('Неизвестный тип транзакции.');
            }
        } catch (error) {
            journal.status = 'rollback_failed'; journal.recoveryError = safeErrorMessage(error);
            await writeJournal(journalPath, journal).catch(() => {});
            console.error('Не удалось восстановить транзакцию:', name, error);
        }
    }
}

async function installPackageBundle(pkg) {
    await assertDotaCanBeModified();
    const target = resolveInstallDirectory(pkg.language);
    await assertSafeInstallDirectory(target);
    const bundle = validateVpkBundle(pkg.parts);
    const clientVersion = getDotaClientVersion();
    const buildId = getSteamBuildId();
    const activeLanguage = getActiveDotaLanguage();
    if (clientVersion === null || activeLanguage !== pkg.language) throw new Error('Версия или язык Dota 2 изменились до начала установки.');
    if (clientVersion < pkg.min_build_id || clientVersion > pkg.max_build_id) throw new Error('Текущая версия Dota 2 несовместима с пакетом.');
    const registry = await readInstallRegistry();
    if (Object.hasOwn(registry.packages, pkg.id)) {
        const status = await getPackageStatus(pkg);
        if (status.status === 'installed' || status.status === 'legacy_installed') return { success: true, alreadyInstalled: true, message: 'Этот пакет уже установлен.' };
        throw new Error('Для пакета уже существует запись установки. Сначала выполните безопасное удаление.');
    }
    for (const [otherId, record] of Object.entries(registry.packages)) {
        validateRegistryRecord(otherId, record);
        if (record.slot === bundle.slot && path.resolve(record.targetDirectory).toLowerCase() === path.resolve(target).toLowerCase()) {
            throw new Error(`VPK-слот ${bundle.slot} уже занят пакетом ${otherId}. Сначала удалите его.`);
        }
    }
    const tx = crypto.randomUUID();
    const downloads = path.join(USER_DATA, 'downloads');
    const backupDir = path.join(USER_DATA, 'backups', pkg.id, tx);
    const txDir = path.join(USER_DATA, 'transactions');
    const journalPath = path.join(txDir, `${tx}.json`);
    const staging = path.join(target, `.tempest-staging-${tx}`);
    const rollback = path.join(target, `.tempest-rollback-${tx}`);
    const temps = []; const ops = [];
    const journal = {
        id: tx, operationType: 'install', packageId: pkg.id, language: pkg.language,
        clientVersion, buildId, slot: bundle.slot, status: 'downloading', targetDirectory: target,
        backupDirectory: backupDir, stagingDirectory: staging, rollbackDirectory: rollback,
        createdAt: new Date().toISOString(), files: pkg.parts.map(part => ({
            fileName: part.file_name, sha256: part.sha256.toLowerCase(), downloadPath: path.join(downloads, `${tx}-${part.file_name}.part`),
            existed: null, oldMoved: false, newMoved: false
        }))
    };
    await writeJournal(journalPath, journal);
    try {
        await Promise.all([
            fs.promises.mkdir(downloads, { recursive: true }),
            fs.promises.mkdir(backupDir, { recursive: true })
        ]);
        for (let i = 0; i < pkg.parts.length; i++) {
            const part = pkg.parts[i]; const tempPath = journal.files[i].downloadPath;
            temps.push(tempPath); await downloadAndVerifyPart(part, tempPath);
        }
        await assertDotaCanBeModified();
        await assertSafeInstallDirectory(target);
        if (getDotaClientVersion() !== clientVersion || getSteamBuildId() !== buildId || getActiveDotaLanguage() !== activeLanguage) throw new Error('Dota 2 обновилась или изменила язык во время загрузки. Установка отменена.');
        journal.status = 'verified'; await writeJournal(journalPath, journal);
        await fs.promises.mkdir(staging); await fs.promises.mkdir(rollback);
        for (let i = 0; i < pkg.parts.length; i++) {
            const part = pkg.parts[i]; const finalPath = path.join(target, part.file_name);
            const stagedPath = path.join(staging, part.file_name); const rollbackPath = path.join(rollback, part.file_name);
            const backupPath = path.join(backupDir, part.file_name);
            await fs.promises.copyFile(temps[i], stagedPath, fs.constants.COPYFILE_EXCL);
            let existed = false; let originalSha256 = null;
            try {
                const stat = await fs.promises.lstat(finalPath);
                if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Целевой файл ${part.file_name} не является обычным файлом.`);
                existed = true; originalSha256 = await sha256File(finalPath);
                await fs.promises.copyFile(finalPath, backupPath, fs.constants.COPYFILE_EXCL);
                if ((await sha256File(backupPath)).toLowerCase() !== originalSha256.toLowerCase()) throw new Error(`Не удалось проверить резервную копию ${part.file_name}.`);
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
            const operation = { fileName: part.file_name, sha256: part.sha256.toLowerCase(), finalPath, stagedPath, rollbackPath, backupPath: existed ? backupPath : null, existed, originalSha256, oldMoved: false, newMoved: false };
            ops.push(operation);
            Object.assign(journal.files[i], { existed, rollbackPath, backupPath: operation.backupPath, originalSha256 });
            await writeJournal(journalPath, journal);
        }
        journal.status = 'installing'; await writeJournal(journalPath, journal);
        for (let i = 0; i < ops.length; i++) {
            const operation = ops[i];
            if (operation.existed) { await fs.promises.rename(operation.finalPath, operation.rollbackPath); operation.oldMoved = true; journal.files[i].oldMoved = true; await writeJournal(journalPath, journal); }
            await fs.promises.rename(operation.stagedPath, operation.finalPath); operation.newMoved = true; journal.files[i].newMoved = true; await writeJournal(journalPath, journal);
        }
        const files = [];
        for (const operation of ops) files.push({ fileName: operation.fileName, sha256: operation.sha256, originalBackup: operation.backupPath, originalSha256: operation.originalSha256 });
        registry.packages[pkg.id] = { packageId: pkg.id, packageVersion: pkg.version, language: pkg.language, slot: bundle.slot, targetDirectory: target, backupDirectory: backupDir, transactionId: tx, clientVersion, buildId, installedAt: new Date().toISOString(), files };
        await saveInstallRegistry(registry);
        journal.status = 'committed'; journal.completedAt = new Date().toISOString(); await writeJournal(journalPath, journal);
        await fs.promises.rm(rollback, { recursive: true, force: true }).catch(error => console.warn('Не удалось очистить rollback:', error));
        await fs.promises.rm(staging, { recursive: true, force: true }).catch(error => console.warn('Не удалось очистить staging:', error));
        return { success: true, message: 'VPK-бандл проверен и установлен.', packageId: pkg.id, files: pkg.parts.map(part => part.file_name), installDirectory: target, clientVersion, buildId };
    } catch (error) {
        const errors = []; let failed = false;
        try {
            const current = await readInstallRegistry();
            if (Object.hasOwn(current.packages, pkg.id) && current.packages[pkg.id]?.transactionId === tx) { delete current.packages[pkg.id]; await saveInstallRegistry(current); }
        } catch (registryError) { failed = true; errors.push(`реестр: ${registryError.message}`); }
        for (const operation of [...ops].reverse()) {
            try {
                if (operation.newMoved && fs.existsSync(operation.finalPath)) {
                    const stat = await fs.promises.lstat(operation.finalPath);
                    if (!stat.isFile() || stat.isSymbolicLink() || (await sha256File(operation.finalPath)).toLowerCase() !== operation.sha256) throw new Error('текущий файл изменён извне, автоматическое удаление запрещено');
                    await fs.promises.rm(operation.finalPath, { force: true });
                }
                if (operation.oldMoved && fs.existsSync(operation.rollbackPath)) {
                    if (fs.existsSync(operation.finalPath)) throw new Error('путь занят при восстановлении оригинала');
                    await fs.promises.rename(operation.rollbackPath, operation.finalPath);
                }
            } catch (rollbackError) { failed = true; errors.push(`${operation.fileName}: ${rollbackError.message}`); }
        }
        if (!failed) {
            await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
            await fs.promises.rm(rollback, { recursive: true, force: true }).catch(() => {});
            await fs.promises.rm(backupDir, { recursive: true, force: true }).catch(() => {});
        }
        journal.status = failed ? 'rollback_failed' : 'rolled_back'; journal.error = error.message; journal.rollbackErrors = errors;
        await writeJournal(journalPath, journal).catch(() => {});
        if (failed) throw new Error(`Установка не удалась, откат требует ручного восстановления. Журнал: ${journalPath}. ${errors.join('; ')}`);
        throw error;
    } finally {
        for (const tempPath of temps) await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    }
}
registerIpcHandler('package:download', async (_event, id) => {
    let acquired = false;
    try {
        validatePackageId(id);
        if (activePackageOperations.size) throw new Error('Другая операция с модами уже выполняется.');
        activePackageOperations.add(id); acquired = true;
        await ensureNoPendingTransactions();
        if (!dotaPath) { const found = await findDotaInstallation(); if (!found.success) throw new Error(found.message); }
        const catalog = await getCatalogInternal(); if (!catalog.success) throw new Error(catalog.message);
        const pkg = catalog.catalog.packages.find(item => item.id === id); if (!pkg) throw new Error('Пакет не найден в проверенном каталоге.');
        const clientVersion = getDotaClientVersion(); if (clientVersion === null) throw new Error('Не удалось определить ClientVersion Dota 2.');
        if (clientVersion < pkg.min_build_id || clientVersion > pkg.max_build_id) throw new Error(`Пакет несовместим с ClientVersion ${clientVersion}; поддерживается ${pkg.min_build_id}–${pkg.max_build_id}.`);
        const language = getActiveDotaLanguage(); if (!language) throw new Error('Язык Dota 2 не удалось определить по UserConfig.language в appmanifest_570.acf. Установка остановлена.');
        if (language !== pkg.language) throw new Error(`Язык пакета (${pkg.language}) не совпадает с языком Dota 2 (${language}).`);
        return await installPackageBundle(pkg);
    } catch (error) { console.error('Ошибка установки:', error); return { success: false, message: safeErrorMessage(error) }; }
    finally { if (acquired) activePackageOperations.delete(id); }
});

async function removePackageBundle(id) {
    await assertDotaCanBeModified();
    const registry = await readInstallRegistry();
    if (!Object.hasOwn(registry.packages, id)) return { success: true, alreadyRemoved: true, message: 'Пакет не зарегистрирован как установленный.' };
    const record = registry.packages[id]; validateRegistryRecord(id, record);
    const target = path.resolve(record.targetDirectory); await assertSafeInstallDirectory(target);
    const currentVersion = getDotaClientVersion();
    const legacy = !Number.isSafeInteger(record.clientVersion);
    const sameVersion = !legacy && currentVersion !== null && record.clientVersion === currentVersion;
    const scanned = []; const untouchedFiles = [];
    for (const file of record.files) {
        const currentPath = path.join(target, file.fileName);
        let exists = false; let skipCurrent = false;
        try {
            const stat = await fs.promises.lstat(currentPath);
            if (!stat.isFile() || stat.isSymbolicLink()) skipCurrent = true;
            else { exists = true; const currentHash = await sha256File(currentPath); if (currentHash.toLowerCase() !== file.sha256.toLowerCase()) skipCurrent = true; }
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (skipCurrent) { exists = false; untouchedFiles.push(file.fileName); }
        scanned.push({ file, fileName: file.fileName, currentPath, exists, skipCurrent });
    }
    const restoreOriginals = sameVersion && untouchedFiles.length === 0;
    const actions = [];
    for (const item of scanned) {
        const file = item.file; let backupExists = false;
        if (restoreOriginals && file.originalBackup) {
            try {
                const stat = await fs.promises.lstat(file.originalBackup);
                if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Резервная копия ${file.fileName} повреждена.`);
                backupExists = true;
                if ((await sha256File(file.originalBackup)).toLowerCase() !== file.originalSha256.toLowerCase()) throw new Error(`Резервная копия ${file.fileName} повреждена.`);
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
            if (file.originalBackup && !backupExists) throw new Error(`Не найдена резервная копия исходного ${file.fileName}. Удаление остановлено.`);
        }
        actions.push({ fileName: item.fileName, currentPath: item.currentPath, originalBackup: restoreOriginals ? (file.originalBackup || null) : null, originalSha256: restoreOriginals ? (file.originalSha256 || null) : null, exists: item.exists, backupExists, skipCurrent: item.skipCurrent });
    }
    const tx = crypto.randomUUID(); const txDirectory = path.join(USER_DATA, 'transactions');
    const journalPath = path.join(txDirectory, `${tx}.json`);
    const rollbackDirectory = path.join(target, `.tempest-remove-rollback-${tx}`);
    const registryBackup = JSON.parse(JSON.stringify(registry));
    const journal = {
        id: tx, operationType: 'remove', packageId: id, language: record.language,
        clientVersion: currentVersion, buildId: getSteamBuildId(), status: 'removing',
        targetDirectory: target, rollbackDirectory, restoreOriginals, legacyRecord: legacy, staleRecord: !legacy && !sameVersion,
        registryBackup, createdAt: new Date().toISOString(),
        files: actions.map((action, index) => ({
            fileName: action.fileName, movedCurrent: false, restoredBackup: false,
            hadCurrent: action.exists, hadBackup: action.backupExists, skippedModified: action.skipCurrent,
            originalBackup: action.originalBackup, originalSha256: restoreOriginals ? (record.files[index].originalSha256 || null) : null,
            packageSha256: record.files[index].sha256
        }))
    };
    try {
        await writeJournal(journalPath, journal);
        await fs.promises.mkdir(rollbackDirectory);
        for (let index = 0; index < actions.length; index++) {
            const action = actions[index]; const journalFile = journal.files[index];
            if (action.exists) {
                await fs.promises.rename(action.currentPath, path.join(rollbackDirectory, action.fileName));
                journalFile.movedCurrent = true;
                await writeJournal(journalPath, journal);
            }
            if (restoreOriginals && action.backupExists) {
                if (fs.existsSync(action.currentPath)) throw new Error(`Путь ${action.fileName} неожиданно занят.`);
                await fs.promises.copyFile(action.originalBackup, action.currentPath, fs.constants.COPYFILE_EXCL);
                journalFile.restoredBackup = true;
                await writeJournal(journalPath, journal);

                // Do not commit the uninstall until the restored original is verified.
                const restoredStat = await fs.promises.lstat(action.currentPath);
                if (!restoredStat.isFile() || restoredStat.isSymbolicLink() ||
                    (await sha256File(action.currentPath)).toLowerCase() !== action.originalSha256.toLowerCase()) {
                    throw new Error(`Не удалось подтвердить восстановление исходного файла ${action.fileName}.`);
                }
            }
        }

        const removedFiles = [];
        const restoredFiles = [];
        for (const action of actions) {
            if (restoreOriginals && action.backupExists) {
                restoredFiles.push(action.fileName);
            } else if (action.exists) {
                try {
                    await fs.promises.lstat(action.currentPath);
                    throw new Error(`Файл оптимизации ${action.fileName} всё ещё находится на месте после удаления.`);
                } catch (error) {
                    if (error.code !== 'ENOENT') throw error;
                }
                removedFiles.push(action.fileName);
            }
        }

        delete registry.packages[id]; await saveInstallRegistry(registry);
        journal.status = 'removed'; journal.completedAt = new Date().toISOString(); await writeJournal(journalPath, journal);
        await fs.promises.rm(rollbackDirectory, { recursive: true, force: true }).catch(error => console.warn('Не удалось очистить rollback удаления:', error));
        if (restoreOriginals) await fs.promises.rm(record.backupDirectory, { recursive: true, force: true }).catch(error => console.warn('Не удалось очистить backup:', error));
        const message = restoreOriginals
            ? (restoredFiles.length
                ? `Оптимизация снята. Оригинальные игровые архивы восстановлены: ${restoredFiles.join(', ')}. Эти VPK-файлы должны оставаться в папке Dota 2 — они нужны самой игре.`
                : `Оптимизация снята. Файлы пакета удалены: ${removedFiles.join(', ')}.`)
            : `Оптимизация снята безопасно. Удалены файлы пакета: ${removedFiles.join(', ') || 'нет'}.${untouchedFiles.length ? ` Изменённые или неизвестные файлы оставлены без изменений: ${untouchedFiles.join(', ')}.` : ''} Запусти проверку целостности файлов Dota 2 в Steam.`;
        return { success: true, message, packageId: id, originalsRestored: restoreOriginals, restoredFiles, removedFiles, legacyRecord: legacy, staleRecord: !legacy && !sameVersion, untouchedFiles };
    } catch (error) {
        let failed = false; const errors = [];
        for (let index = actions.length - 1; index >= 0; index--) {
            const action = actions[index]; const journalFile = journal.files[index];
            try {
                if (journalFile.restoredBackup) {
                    const stat = await fs.promises.lstat(action.currentPath);
                    if (!stat.isFile() || stat.isSymbolicLink() || (await sha256File(action.currentPath)).toLowerCase() !== journalFile.originalSha256.toLowerCase()) throw new Error('восстановленный файл изменён извне');
                    await fs.promises.rm(action.currentPath, { force: true });
                }
                if (journalFile.movedCurrent) {
                    const rollbackPath = path.join(rollbackDirectory, action.fileName);
                    if (!fs.existsSync(rollbackPath)) throw new Error('не найдена rollback-копия перемещённого файла');
                    if (fs.existsSync(action.currentPath)) throw new Error('путь занят при возврате файла');
                    await fs.promises.rename(rollbackPath, action.currentPath);
                }
            } catch (rollbackError) { failed = true; errors.push(`${action.fileName}: ${rollbackError.message}`); }
        }
        if (!failed) await saveInstallRegistry(registryBackup).catch(registryError => { failed = true; errors.push(`реестр: ${registryError.message}`); });
        journal.status = failed ? 'rollback_failed' : 'remove_rolled_back'; journal.error = error.message; journal.rollbackErrors = errors;
        await writeJournal(journalPath, journal).catch(() => {});
        if (failed) throw new Error(`Удаление прервано; откат требует восстановления. Журнал: ${journalPath}. ${errors.join('; ')}`);
        throw error;
    }
}
registerIpcHandler('package:remove', async (_event, id) => {
    let acquired = false;
    try {
        validatePackageId(id);
        if (activePackageOperations.size) throw new Error('Другая операция с модами уже выполняется.');
        activePackageOperations.add(id); acquired = true;
        await ensureNoPendingTransactions();
        if (!dotaPath) { const found = await findDotaInstallation(); if (!found.success) throw new Error(found.message); }
        return await removePackageBundle(id);
    } catch (error) { console.error('Ошибка удаления:', error); return { success: false, message: safeErrorMessage(error) }; }
    finally { if (acquired) activePackageOperations.delete(id); }
});


function buildDotaGameLaunchArgs(config) {
    const modes = new Set(['default', 'windowed', 'borderless', 'fullscreen']);
    const resolutions = new Set(['default', '1280x720', '1600x900', '1920x1080', '2560x1440', '3840x2160']);
    const rates = new Set(['default', '60', '75', '90', '120', '144', '165', '240']);
    const renderers = new Set(['dx11', 'vulkan']);
    const mode = config.displayMode ?? 'default';
    const resolution = config.resolution ?? 'default';
    const rate = String(config.refreshRate ?? 'default');
    const renderer = config.renderer ?? 'dx11';
    if (!modes.has(mode) || !resolutions.has(resolution) || !rates.has(rate) || !renderers.has(renderer)) {
        throw new Error('Некорректные параметры запуска. Проверь настройки лаунчера.');
    }
    const args = [];
    if (mode === 'windowed') args.push('-windowed');
    if (mode === 'borderless') args.push('-windowed', '-noborder');
    if (mode === 'fullscreen') args.push('-fullscreen');
    if (resolution !== 'default') { const [w, h] = resolution.split('x').map(Number); args.push('-w', String(w), '-h', String(h)); }
    if (rate !== 'default') args.push('-refresh', rate);
    args.push(renderer === 'vulkan' ? '-vulkan' : '-dx11');
    const text = typeof config.customArgs === 'string' ? config.customArgs : '';
    if (text.length > 500 || /[;"'\\\\&|<>\x00-\x1f]/.test(text)) throw new Error('Дополнительные параметры содержат недопустимые символы или превышают лимит 500 символов.');
    const tokens = text.trim() ? text.trim().split(/\s+/) : [];
    const allowed = new Set(['-novid', '-console', '-high', '-nojoy', '-nohltv', '-preload', '-vconsole']);
    const allowedLanguages = new Set(['english', 'russian', 'schinese', 'tchinese', 'japanese', 'koreana', 'thai', 'bulgarian', 'czech', 'danish', 'dutch', 'finnish', 'french', 'german', 'greek', 'hungarian', 'italian', 'norwegian', 'polish', 'brazilian', 'portuguese', 'romanian', 'russian', 'spanish', 'swedish', 'turkish', 'ukrainian', 'vietnamese']);
    const seen = new Set();
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (allowed.has(token) && !seen.has(token)) { seen.add(token); args.push(token); continue; }
        if (token === '-language' && i + 1 < tokens.length) {
            const language = tokens[i + 1].toLowerCase();
            if (allowedLanguages.has(language) && !seen.has(token)) { seen.add(token); args.push(token, language); i++; continue; }
        }
        if (token === '+fps_max' && i + 1 < tokens.length && /^\\d{1,4}$/.test(tokens[i + 1])) {
            const limit = Number(tokens[i + 1]);
            if (limit <= 1000 && !seen.has(token)) { seen.add(token); args.push(token, String(limit)); i++; continue; }
        }
        throw new Error('Недопустимый дополнительный параметр: ' + token + '. Проверь список разрешённых параметров в настройках.');
    }
    if (args.length > 24) throw new Error('Слишком много параметров запуска.');
    return args;
}
registerIpcHandler('dota:launch', async (_event, options = {}) => {
    if (!dotaPath) { const found = await findDotaInstallation(); if (!found.success) return found; }
    const exe = steamPath && path.join(steamPath, 'steam.exe');
    if (!exe || !fs.existsSync(exe)) return { success: false, message: 'Не удалось определить Steam для найденной игры.' };
    const config = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    const mode = config.applyMode === 'steam' ? 'steam' : 'temporary';
    try {
        const gameArgs = buildDotaGameLaunchArgs(config);
        if (mode === 'steam') await applyPersistentSteamLaunchOptions(gameArgs.join(' '));
        else await restorePersistentSteamLaunchOptions();
        const args = ['-applaunch', '570', ...(mode === 'temporary' ? gameArgs : [])];
        const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true });
        child.once('error', error => console.error('Ошибка запуска Steam:', error));
        child.unref();
        return {
            success: true,
            message: mode === 'steam'
                ? 'Параметры записаны в Steam. Запускается Steam с обновлёнными настройками Dota 2.'
                : 'Dota 2 запускается с параметрами TempestCore. Настройки запуска Steam восстановлены.'
        };
    } catch (error) {
        console.error('Ошибка подготовки запуска Dota 2:', error);
        return { success: false, message: error.message || 'Не удалось подготовить запуск Dota 2.' };
    }
});


function tokenizeVdf(source) {
    const tokens = [];
    let i = 0;
    while (i < source.length) {
        if (/\s/.test(source[i])) { i++; continue; }
        if (source[i] === '/' && source[i + 1] === '/') { while (i < source.length && source[i] !== '\n') i++; continue; }
        if (source[i] === '{' || source[i] === '}') { tokens.push({ type: source[i] === '{' ? 'open' : 'close', start: i, end: i + 1 }); i++; continue; }
        if (source[i] === '"') {
            const start = i++; let value = ''; let closed = false;
            while (i < source.length) {
                const ch = source[i++];
                if (ch === '\\' && i < source.length) value += source[i++];
                else if (ch === '"') { closed = true; break; }
                else value += ch;
            }
            if (!closed) throw new Error('В localconfig.vdf обнаружена незакрытая строка.');
            tokens.push({ type: 'string', value, start, end: i }); continue;
        }
        const start = i;
        while (i < source.length && !/[\s{}]/.test(source[i])) i++;
        tokens.push({ type: 'string', value: source.slice(start, i), start, end: i });
    }
    return tokens;
}
function findVdfNode(tokens, parts) {
    const pairs = new Map(), stack = [];
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].type === 'open') stack.push(i);
        else if (tokens[i].type === 'close') { const open = stack.pop(); if (open !== undefined) pairs.set(open, i); }
    }
    function scan(start, end, depth) {
        for (let i = start; i + 1 < end;) {
            const key = tokens[i], value = tokens[i + 1];
            if (key.type !== 'string') { i++; continue; }
            if (key.value.toLowerCase() === parts[depth].toLowerCase()) {
                if (depth === parts.length - 1) {
                    if (value.type === 'string') return { kind: 'value', token: value };
                    if (value.type === 'open' && pairs.has(i + 1)) return { kind: 'object', open: i + 1, close: pairs.get(i + 1) };
                } else if (value.type === 'open' && pairs.has(i + 1)) {
                    const found = scan(i + 2, pairs.get(i + 1), depth + 1);
                    if (found) return found;
                    i = pairs.get(i + 1) + 1; continue;
                }
            }
            i = value.type === 'open' && pairs.has(i + 1) ? pairs.get(i + 1) + 1 : i + 2;
        }
        return null;
    }
    return parts.length ? scan(0, tokens.length, 0) : null;
}
const DOTA_LAUNCH_OPTIONS_PATH = ['UserLocalConfigStore', 'Software', 'Valve', 'Steam', 'apps', '570'];
function getSteamLaunchOptionsFromVdf(source) {
    const node = findVdfNode(tokenizeVdf(source), [...DOTA_LAUNCH_OPTIONS_PATH, 'LaunchOptions']);
    return node?.kind === 'value' ? node.token.value : '';
}
function setSteamLaunchOptionsInVdf(source, value) {
    const tokens = tokenizeVdf(source);
    const escaped = String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const app = findVdfNode(tokens, DOTA_LAUNCH_OPTIONS_PATH);
    if (app?.kind === 'object') {
        const existing = findVdfNode(tokens, [...DOTA_LAUNCH_OPTIONS_PATH, 'LaunchOptions']);
        if (existing?.kind === 'value') {
            const t = existing.token;
            return source.slice(0, t.start) + '"' + escaped + '"' + source.slice(t.end);
        }
        const close = tokens[app.close];
        return source.slice(0, close.start) + '\n\t\t\t\t"LaunchOptions" "' + escaped + '"\n\t\t\t' + source.slice(close.start);
    }
    const apps = findVdfNode(tokens, DOTA_LAUNCH_OPTIONS_PATH.slice(0, -1));
    if (apps?.kind !== 'object') throw new Error('В localconfig.vdf не найдена секция Steam → apps. Файл не изменён.');
    const close = tokens[apps.close];
    return source.slice(0, close.start) + '\n\t\t\t"570"\n\t\t\t{\n\t\t\t\t"LaunchOptions" "' + escaped + '"\n\t\t\t}\n\t\t' + source.slice(close.start);
}
function getSteamLaunchStatePath() {
    if (!USER_DATA) throw new Error('Хранилище TempestCore ещё не инициализировано.');
    return path.join(USER_DATA, 'steam-launch-options-570.json');
}
async function isSteamClientRunning() {
    if (process.platform !== 'win32') throw new Error('Изменение параметров Steam поддерживается только в Windows.');
    const { stdout } = await execFilePromise('tasklist.exe', ['/FI', 'IMAGENAME eq steam.exe', '/FO', 'CSV', '/NH'], { timeout: 5000 });
    return /"steam\.exe"/i.test(stdout);
}
async function resolveSteamLocalConfigPath() {
    if (!steamPath) throw new Error('Сначала найдите установленную Dota 2.');
    const root = path.join(steamPath, 'userdata');
    try {
        const login = await fs.promises.readFile(path.join(steamPath, 'config', 'loginusers.vdf'), 'utf8');
        const users = extractVdfSection(login, 'users') || '';
        const ids = [...users.matchAll(/"(\d{17})"\s*\{/g)].map(m => m[1]);
        for (const id of ids) {
            const block = extractVdfSection(users, id);
            if (!block || !/"MostRecent"\s+"1"/i.test(block)) continue;
            const accountId = (BigInt(id) - STEAM_ID64_BASE).toString();
            const candidate = path.join(root, accountId, 'config', 'localconfig.vdf');
            if (fs.existsSync(candidate)) return candidate;
        }
    } catch (error) { if (error.code !== 'ENOENT') console.warn('Не удалось определить последний аккаунт Steam:', error); }
    const candidates = [];
    try {
        for (const entry of await fs.promises.readdir(root, { withFileTypes: true })) {
            if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
            const candidate = path.join(root, entry.name, 'config', 'localconfig.vdf');
            try { const stat = await fs.promises.stat(candidate); candidates.push({ path: candidate, mtime: stat.mtimeMs }); } catch {}
        }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (candidates.length === 1) return candidates[0].path;
    if (candidates.length > 1) {
        throw new Error('Найдено несколько аккаунтов Steam, а активный определить не удалось. Войди в нужный аккаунт Steam и повтори попытку.');
    }
    throw new Error('Не найден localconfig.vdf активного аккаунта Steam.');
}
async function readSteamLaunchState() {
    try {
        const state = JSON.parse(await fs.promises.readFile(getSteamLaunchStatePath(), 'utf8'));
        if (!state || state.schema_version !== 1 || typeof state.configPath !== 'string' ||
            typeof state.original !== 'string' || typeof state.lastApplied !== 'string') {
            throw new Error('Резервная копия параметров Steam повреждена. Изменение отменено.');
        }
        return state;
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function writeTextAtomic(filePath, content) {
    const temp = filePath + '.' + crypto.randomUUID() + '.tmp';
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    try {
        const handle = await fs.promises.open(temp, 'wx');
        try { await handle.writeFile(content, 'utf8'); await handle.sync(); } finally { await handle.close(); }
        await fs.promises.rename(temp, filePath);
    } catch (error) { await fs.promises.rm(temp, { force: true }).catch(() => {}); throw error; }
}
async function applyPersistentSteamLaunchOptions(options) {
    if (await isSteamClientRunning()) throw new Error('Для постоянного сохранения полностью закрой Steam через меню Steam → Выход. Затем снова нажми «Запустить игру» в TempestCore.');
    const configPath = await resolveSteamLocalConfigPath();
    const source = await fs.promises.readFile(configPath, 'utf8');
    const current = getSteamLaunchOptionsFromVdf(source);
    const previous = await readSteamLaunchState();
    if (previous && path.resolve(previous.configPath).toLowerCase() !== path.resolve(configPath).toLowerCase()) {
        throw new Error('Параметры ранее сохранялись для другого аккаунта Steam. Вернись в тот аккаунт, чтобы восстановить его настройки.');
    }
    if (previous && current !== previous.lastApplied && current !== previous.original) {
        throw new Error('Параметры запуска Steam изменились вне TempestCore. Обновление отменено, чтобы не затереть изменения.');
    }
    const original = previous?.original ?? current;
    const next = [original.trim(), options.trim()].filter(Boolean).join(' ');
    if (next.length > 7000) throw new Error('Строка параметров запуска Steam слишком длинная.');
    const state = { schema_version: 1, configPath, original, lastApplied: next };
    await writeJsonAtomic(getSteamLaunchStatePath(), state);
    try { await writeTextAtomic(configPath, setSteamLaunchOptionsInVdf(source, next)); }
    catch (error) {
        if (previous) await writeJsonAtomic(getSteamLaunchStatePath(), previous).catch(() => {});
        else await fs.promises.rm(getSteamLaunchStatePath(), { force: true }).catch(() => {});
        throw error;
    }
}
async function restorePersistentSteamLaunchOptions() {
    const state = await readSteamLaunchState();
    if (!state) return;
    if (await isSteamClientRunning()) throw new Error('В Steam сохранены параметры TempestCore. Чтобы перейти на временный режим, полностью закрой Steam через меню Steam → Выход и повтори запуск.');
    const root = path.resolve(steamPath, 'userdata');
    const configPath = path.resolve(state.configPath);
    if (!isInsideDirectory(root, configPath) || path.basename(configPath).toLowerCase() !== 'localconfig.vdf') {
        throw new Error('Путь резервной копии Steam не прошёл проверку. Файл не изменён.');
    }
    const source = await fs.promises.readFile(configPath, 'utf8');
    const current = getSteamLaunchOptionsFromVdf(source);
    if (current !== state.lastApplied && current !== state.original) {
        throw new Error('Параметры запуска Steam изменились вне TempestCore. Восстановление отменено, чтобы не затереть изменения.');
    }
    if (current !== state.original) await writeTextAtomic(configPath, setSteamLaunchOptionsInVdf(source, state.original));
    await fs.promises.rm(getSteamLaunchStatePath(), { force: true });
}

registerIpcHandler('dota:version',async()=>{if(!dotaPath){const f=await findDotaInstallation();if(!f.success)return f;}const cv=getDotaClientVersion();if(cv===null)return {success:false,message:'Не удалось прочитать ClientVersion из steam.inf.'};return {success:true,clientVersion:cv,buildId:getSteamBuildId(),language:getActiveDotaLanguage()};});

if(gotSingleInstanceLock){
    app.whenReady().then(async () => {
        initializePaths();
        const discovery = await findDotaInstallation();
        if (!discovery.success) console.warn('Dota 2 не обнаружена до recovery:', discovery.message);
        try { await recoverTransactions(); }
        catch (error) { console.error('Recovery отложен из-за ошибки:', error); }
        try {
            const skinStudio = createSkinStudio({
                fs, path, crypto, zlib, userData: USER_DATA,
                registerIpcHandler, fetchWithRedirects, readResponseLimited,
                activePackageOperations,
                getDotaPath: () => dotaPath,
                findDotaInstallation,
                getActiveDotaLanguage,
                resolveInstallDirectory,
                assertDotaCanBeModified,
                assertSafeInstallDirectory,
                openPath: target => shell.openPath(target)
            });
            try { await skinStudio.recover(); }
            catch (error) { console.error('Восстановление Skin Studio отложено:', error); }
        } catch (error) {
            console.error('Skin Studio временно отключена из-за ошибки инициализации:', error);
        }
        createWindow();
    }).catch(error => { console.error('Ошибка инициализации TempestCore:', error); app.quit(); });
    app.on('activate',()=>{if(BrowserWindow.getAllWindows().length===0)createWindow();});
    app.on('window-all-closed',()=>{if(process.platform!=='darwin')app.quit();});
}