'use strict';

const crypto = require('crypto');
const zlib = require('zlib');

const MODS_URLS = [
    'https://raw.githubusercontent.com/h6rd/Dota2PornFxWeb/main/assets/data/mods.json',
    'https://cdn.jsdelivr.net/gh/h6rd/Dota2PornFxWeb@main/assets/data/mods.json'
];
const MANIFEST_URLS = [
    'https://raw.githubusercontent.com/h6rd/Dota2PornFx/main/manifest.json',
    'https://cdn.jsdelivr.net/gh/h6rd/Dota2PornFx@main/manifest.json'
];
const DATA_HOSTS = new Set(['raw.githubusercontent.com', 'cdn.jsdelivr.net']);
const DOWNLOAD_HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const PREVIEW_BASE = 'https://cdn.jsdelivr.net/gh/h6rd/Dota2PornFxWeb@mirror/assets/previews';
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED = 384 * 1024 * 1024;
const MAX_SINGLE_VPK_BYTES = 256 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 20000;
const SKIN_SLOT_START = 68;
const SKIN_SLOT_END = 99;
const CATEGORY_NAMES = Object.freeze({
    heroes: 'Герои',
    'hero-items': 'Предметы героев',
    terrains: 'Ландшафты',
    trees: 'Деревья',
    backgrounds: 'Фоны',
    huds: 'Интерфейс HUD',
    shaders: 'Шейдеры',
    'item-effects': 'Эффекты предметов',
    'item-icons': 'Иконки предметов',
    'hero-icons': 'Иконки героев',
    'hero-sounds': 'Звуки героев',
    sounds: 'Звуки',
    music: 'Музыка',
    announcers: 'Аннонсеры',
    couriers: 'Курьеры',
    wards: 'Варды',
    river: 'Река',
    roshan: 'Рошан',
    ancient: 'Древние',
    creeps: 'Крипы',
    'neutral-creeps': 'Нейтральные крипы',
    towers: 'Башни',
    'creep-deny': 'Анимации добивания',
    'mega-kill': 'Мега-киллы',
    'high-five': 'Дай пять',
    'ranged-attack': 'Дальние атаки',
    'versus-screens': 'Экраны противостояния',
    emblems: 'Эмблемы',
    pedestal: 'Пьедесталы',
    pings: 'Пинги',
    cursors: 'Курсоры',
    fonts: 'Шрифты',
    ranks: 'Звания',
    herofx: 'Эффекты героев',
    parts: 'Элементы интерфейса',
    'ti-bp-effects': 'Эффекты компендиума',
    packs: 'Наборы',
    optimization: 'Оптимизация',
    other: 'Другое'
});

function sha256Buffer(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}
function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function safeJsonParse(buffer, label) {
    try { return JSON.parse(buffer.toString('utf8')); }
    catch (error) {
        if (error instanceof SyntaxError) throw new Error(label + ': получен некорректный JSON.');
        throw error;
    }
}
function normalizeKey(value) {
    return String(value || '').trim().replace(/\\/g, '/').toLowerCase();
}
function safeFileName(value) {
    if (typeof value !== 'string' || value.length > 240) throw new Error('В каталоге указано некорректное имя архива.');
    const name = value.split(/[\\/]/).pop();
    if (!name || name === '.' || name === '..' || /[<>:"|?*\x00-\x1f]/.test(name) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
        throw new Error('Имя архива не прошло проверку безопасности.');
    }
    return name;
}
function makePreviewUrl(category, preview) {
    if (typeof category !== 'string' || !/^[a-z0-9-]{1,60}$/i.test(category) ||
        typeof preview !== 'string' || preview.length > 240 || !/\.(?:webp|png|jpe?g|gif)$/i.test(preview)) return null;
    const parts = preview.replace(/\\/g, '/').split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || /[\x00-\x1f]/.test(part))) return null;
    return PREVIEW_BASE + '/' + encodeURIComponent(category) + '/' + parts.map(encodeURIComponent).join('/');
}
function makePreviewFallbackUrl(category, preview) {
    const primary = makePreviewUrl(category, preview);
    return primary
        ? 'https://raw.githubusercontent.com/h6rd/Dota2PornFxWeb/mirror/assets/previews' + primary.slice(PREVIEW_BASE.length)
        : null;
}
function buildCategoryName(id) {
    if (CATEGORY_NAMES[id]) return CATEGORY_NAMES[id];
    return String(id).split('-').map(part => part ? part[0].toUpperCase() + part.slice(1) : '').join(' ');
}
function safeAuthor(mod) {
    if (!Array.isArray(mod.links)) return '';
    const item = mod.links.find(link => isPlainObject(link) && link.type === 'author' && typeof link.url === 'string');
    return item ? item.url.slice(0, 100) : '';
}

function flattenCatalog(modsJson, manifestJson) {
    if (!isPlainObject(modsJson) || !isPlainObject(modsJson.modsData) || !isPlainObject(manifestJson) ||
        !Array.isArray(manifestJson.files) || manifestJson.files.length > 12000) {
        throw new Error('Структура каталога D2PFX не прошла проверку.');
    }
    const filesByKey = new Map();
    for (const file of manifestJson.files) {
        if (!isPlainObject(file) || typeof file.category !== 'string' || typeof file.name !== 'string' ||
            typeof file.url !== 'string' || !Number.isSafeInteger(file.size) || file.size < 1 ||
            file.size > MAX_ARCHIVE_BYTES || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(file.sha256)) continue;
        let url;
        let safeName;
        let safeAsset;
        try {
            url = new URL(file.url);
            safeName = safeFileName(file.name);
            safeAsset = typeof file.asset === 'string' ? safeFileName(file.asset) : safeName;
        } catch (_) { continue; }
        if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.port ||
            !/^\/h6rd\/Dota2PornFx\/releases\/download\/[a-z0-9._-]+\/[^/]+$/i.test(url.pathname)) continue;
        const key = normalizeKey(file.category + '/' + file.name);
        if (!filesByKey.has(key)) {
            filesByKey.set(key, {
                category: file.category,
                name: safeName,
                asset: safeAsset,
                tag: typeof file.tag === 'string' ? file.tag.slice(0, 80) : '',
                size: file.size,
                sha256: file.sha256.toLowerCase(),
                url: url.href,
                date: Number.isSafeInteger(file.date) ? file.date : 0
            });
        }
    }

    const mods = [];
    const categories = [];
    const categoryCounts = new Map();
    const addMod = (categoryId, groupId, groupName, mod) => {
        if (!isPlainObject(mod) || typeof mod.name !== 'string' || !mod.name.trim()) return;
        const variantSource = Array.isArray(mod.styles) && mod.styles.length
            ? mod.styles.filter(style => isPlainObject(style) && typeof style.file === 'string')
            : (typeof mod.file === 'string' ? [{ label: '', file: mod.file, preview: mod.preview }] : []);
        const variants = [];
        for (const style of variantSource.slice(0, 40)) {
            let fileName;
            try { fileName = safeFileName(style.file); } catch (_) { continue; }
            const releaseFile = filesByKey.get(normalizeKey(categoryId + '/' + fileName));
            if (!releaseFile) continue;
            variants.push({
                label: typeof style.label === 'string' ? style.label.slice(0, 80) : '',
                fileName,
                preview: makePreviewUrl(categoryId, typeof style.preview === 'string' ? style.preview : mod.preview),
                previewFallback: makePreviewFallbackUrl(categoryId, typeof style.preview === 'string' ? style.preview : mod.preview),
                release: releaseFile
            });
        }
        if (!variants.length && typeof mod.file === 'string') {
            try {
                const baseName = safeFileName(mod.file);
                const releaseFile = filesByKey.get(normalizeKey(categoryId + '/' + baseName));
                if (releaseFile) variants.push({
                    label: '', fileName: baseName,
                    preview: makePreviewUrl(categoryId, typeof mod.preview === 'string' ? mod.preview : ''),
                    previewFallback: makePreviewFallbackUrl(categoryId, typeof mod.preview === 'string' ? mod.preview : ''),
                    release: releaseFile
                });
            } catch (_) { }
        }
        if (!variants.length) return;
        const idSeed = categoryId + '\0' + (groupId || '') + '\0' + mod.name;
        const id = crypto.createHash('sha256').update(idSeed).digest('hex').slice(0, 24);
        const record = {
            id,
            name: mod.name.slice(0, 160),
            category: categoryId,
            categoryName: buildCategoryName(categoryId),
            groupId: groupId || '',
            groupName: groupName || '',
            author: safeAuthor(mod),
            preview: makePreviewUrl(categoryId, typeof mod.preview === 'string' ? mod.preview : ''),
            previewFallback: makePreviewFallbackUrl(categoryId, typeof mod.preview === 'string' ? mod.preview : ''),
            variants,
            tags: isPlainObject(mod.tags) ? {
                effects: mod.tags.effects === true,
                icons: mod.tags.icons === true
            } : { effects: false, icons: false },
            date: Number.isSafeInteger(mod.meta?.date) ? mod.meta.date : 0
        };
        mods.push(record);
        categoryCounts.set(categoryId, (categoryCounts.get(categoryId) || 0) + 1);
    };

    for (const [categoryId, value] of Object.entries(modsJson.modsData)) {
        if (!/^[a-z0-9-]{1,60}$/i.test(categoryId)) continue;
        if (Array.isArray(value)) {
            for (const mod of value) addMod(categoryId, '', '', mod);
        } else if (isPlainObject(value) && Array.isArray(value.groups)) {
            for (const group of value.groups.slice(0, 300)) {
                if (!isPlainObject(group) || !Array.isArray(group.mods)) continue;
                const groupId = typeof group.id === 'string' ? group.id.slice(0, 80) : '';
                const groupName = typeof group.name === 'string' ? group.name.slice(0, 100) : '';
                for (const mod of group.mods) addMod(categoryId, groupId, groupName, mod);
            }
        }
        if (categoryCounts.has(categoryId)) {
            categories.push({
                id: categoryId,
                name: buildCategoryName(categoryId),
                count: categoryCounts.get(categoryId)
            });
        }
    }
    mods.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    categories.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    return {
        version: String(manifestJson.generated || ''),
        updatedAt: String(manifestJson.generated || ''),
        categories,
        mods,
        count: mods.length
    };
}

function createSkinStudio(deps) {
    const fs = deps.fs;
    const path = deps.path;
    const crypto = deps.crypto;
    const zlib = deps.zlib;
    const USER_DATA = deps.userData;
    const registerIpcHandler = deps.registerIpcHandler;
    const fetchWithRedirects = deps.fetchWithRedirects;
    const readResponseLimited = deps.readResponseLimited;
    const activePackageOperations = deps.activePackageOperations;
    const getDotaPath = deps.getDotaPath;
    const findDotaInstallation = deps.findDotaInstallation;
    const getActiveDotaLanguage = deps.getActiveDotaLanguage;
    const resolveInstallDirectory = deps.resolveInstallDirectory;
    const assertDotaCanBeModified = deps.assertDotaCanBeModified;
    const assertSafeInstallDirectory = deps.assertSafeInstallDirectory;
    const openPath = deps.openPath;
    const rootDirectory = path.join(USER_DATA, 'skin-studio');
    const downloadsDirectory = path.join(rootDirectory, 'downloads');
    const cachePath = path.join(rootDirectory, 'catalog-cache.json');
    const registryPath = path.join(rootDirectory, 'installed.json');
    const transactionDirectory = path.join(rootDirectory, 'transactions');
    let cachedCatalog = null;
    let catalogPromise = null;

    async function ensureDirectories() {
        await Promise.all([
            fs.promises.mkdir(downloadsDirectory, { recursive: true }),
            fs.promises.mkdir(transactionDirectory, { recursive: true })
        ]);
    }

    async function readJsonUrl(urls, label) {
        let lastError = null;
        for (const url of urls) {
            try {
                const response = await fetchWithRedirects(url, {
                    signal: AbortSignal.timeout(25000),
                    headers: { Accept: 'application/json', 'User-Agent': 'TempestCore/0.2.0' }
                }, 3, DATA_HOSTS);
                if (!response.ok) throw new Error(label + ': HTTP ' + response.status + '.');
                if (!DATA_HOSTS.has(new URL(response.url).hostname)) throw new Error(label + ': ответ получен с недоверенного сервера.');
                return safeJsonParse(await readResponseLimited(response, MAX_JSON_BYTES), label);
            } catch (error) {
                lastError = error;
            }
        }
        throw lastError || new Error(label + ': источники данных недоступны.');
    }

    async function loadCatalog(force) {
        if (!force && cachedCatalog) return cachedCatalog;
        if (catalogPromise) return catalogPromise;
        catalogPromise = (async () => {
            try {
                const results = await Promise.all([
                    readJsonUrl(MODS_URLS, 'Каталог модов'),
                    readJsonUrl(MANIFEST_URLS, 'Манифест загрузок')
                ]);
                const catalog = flattenCatalog(results[0], results[1]);
                if (!catalog.mods.length) throw new Error('D2PFX не вернул ни одного доступного для загрузки мода.');
                cachedCatalog = catalog;
                await ensureDirectories();
                await writeJsonAtomic(cachePath, catalog);
                return catalog;
            } catch (error) {
                if (cachedCatalog) return cachedCatalog;
                try {
                    const disk = JSON.parse(await fs.promises.readFile(cachePath, 'utf8'));
                    if (isPlainObject(disk) && Array.isArray(disk.mods) && Array.isArray(disk.categories)) {
                        cachedCatalog = disk;
                        return disk;
                    }
                } catch (_) { }
                throw error;
            } finally {
                catalogPromise = null;
            }
        })();
        return catalogPromise;
    }

    async function writeJsonAtomic(filePath, data) {
        const tempPath = filePath + '.' + crypto.randomUUID() + '.tmp';
        await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
        try {
            await fs.promises.writeFile(tempPath, JSON.stringify(data, null, 2), { flag: 'wx' });
            await fs.promises.rename(tempPath, filePath);
        } catch (error) {
            await fs.promises.rm(tempPath, { force: true }).catch(() => {});
            throw error;
        }
    }

    async function readRegistry() {
        try {
            const value = JSON.parse(await fs.promises.readFile(registryPath, 'utf8'));
            if (!isPlainObject(value) || value.schema_version !== 1 || !isPlainObject(value.mods)) {
                throw new Error('bad skin registry');
            }
            return value;
        } catch (error) {
            if (error.code === 'ENOENT') return { schema_version: 1, mods: Object.create(null) };
            throw new Error('Реестр Skin Studio повреждён; он не будет перезаписан автоматически.');
        }
    }

    function validateInstalledRecord(id, record, expectedTarget) {
        if (!/^[a-f0-9]{24}$/.test(id) || !isPlainObject(record) || record.id !== id ||
            typeof record.name !== 'string' || typeof record.targetDirectory !== 'string' ||
            path.resolve(record.targetDirectory).toLowerCase() !== path.resolve(expectedTarget).toLowerCase() ||
            !Number.isInteger(record.slot) || record.slot < SKIN_SLOT_START || record.slot > SKIN_SLOT_END ||
            !Array.isArray(record.files) || !record.files.length || record.files.length > 128) {
            throw new Error('Запись установленного мода повреждена.');
        }
        const seen = new Set();
        for (const file of record.files) {
            if (!isPlainObject(file) || typeof file.fileName !== 'string' ||
                !new RegExp('^pak' + record.slot + '_(?:dir|[0-9]{3})\\.vpk$', 'i').test(file.fileName) ||
                seen.has(file.fileName.toLowerCase()) || typeof file.sha256 !== 'string' ||
                !/^[a-f0-9]{64}$/i.test(file.sha256)) throw new Error('Список файлов установленного мода повреждён.');
            seen.add(file.fileName.toLowerCase());
        }
    }

    async function getMod(modId, styleIndex) {
        if (typeof modId !== 'string' || !/^[a-f0-9]{24}$/.test(modId)) throw new Error('Некорректный идентификатор мода.');
        const catalog = await loadCatalog(false);
        const mod = catalog.mods.find(entry => entry.id === modId);
        if (!mod) throw new Error('Мод отсутствует в текущем каталоге D2PFX. Обнови каталог.');
        const index = Number(styleIndex);
        if (!Number.isInteger(index) || index < 0 || index >= mod.variants.length) throw new Error('Выбранный вариант мода недоступен.');
        return { mod, variant: mod.variants[index], styleIndex: index };
    }

    function validateDownloadFile(file) {
        if (!isPlainObject(file) || typeof file.url !== 'string' || typeof file.name !== 'string' ||
            !Number.isSafeInteger(file.size) || file.size < 1 || file.size > MAX_ARCHIVE_BYTES ||
            typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(file.sha256)) {
            throw new Error('Параметры файла не прошли проверку каталога.');
        }
        const url = new URL(file.url);
        if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.port ||
            !/^\/h6rd\/Dota2PornFx\/releases\/download\/[a-z0-9._-]+\/[^/]+$/i.test(url.pathname)) {
            throw new Error('Ссылка на архив не прошла проверку безопасности.');
        }
        return safeFileName(file.name);
    }

    async function chooseDownloadPath(fileName, expectedHash) {
        const base = safeFileName(fileName);
        const extension = path.extname(base) || '.zip';
        const stem = path.basename(base, extension);
        for (let index = 1; index <= 100; index++) {
            const suffix = index === 1 ? '' : ' (' + index + ')';
            const candidate = path.join(downloadsDirectory, stem + suffix + extension);
            try {
                const stat = await fs.promises.lstat(candidate);
                if (!stat.isFile() || stat.isSymbolicLink()) continue;
                const hash = sha256Buffer(await fs.promises.readFile(candidate));
                if (hash === expectedHash) return { filePath: candidate, alreadyExists: true };
            } catch (error) {
                if (error.code === 'ENOENT') return { filePath: candidate, alreadyExists: false };
                throw error;
            }
        }
        throw new Error('Не удалось подобрать имя файла в папке загрузок Skin Studio.');
    }

    async function downloadArchive(file) {
        const fileName = validateDownloadFile(file);
        await ensureDirectories();
        const target = await chooseDownloadPath(fileName, file.sha256.toLowerCase());
        if (target.alreadyExists) {
            return { filePath: target.filePath, fileName: path.basename(target.filePath), alreadyDownloaded: true };
        }
        const tempPath = target.filePath + '.' + crypto.randomUUID() + '.part';
        const response = await fetchWithRedirects(file.url, {
            signal: AbortSignal.timeout(600000),
            headers: { Accept: 'application/octet-stream', 'User-Agent': 'TempestCore/0.2.0', 'Accept-Encoding': 'identity' }
        }, 5, DOWNLOAD_HOSTS);
        if (!response.ok || !DOWNLOAD_HOSTS.has(new URL(response.url).hostname)) {
            await response.body?.cancel().catch(() => {});
            throw new Error('Не удалось скачать архив модификации (HTTP ' + response.status + ').');
        }
        const contentLength = response.headers.get('content-length');
        if (contentLength !== null && Number(contentLength) !== file.size) {
            await response.body?.cancel().catch(() => {});
            throw new Error('Размер скачиваемого архива не совпадает с манифестом D2PFX.');
        }
        if (!response.body) throw new Error('Сервер не передал архив.');
        const hash = crypto.createHash('sha256');
        let total = 0;
        const verifier = new (require('stream').Transform)({
            transform(chunk, _encoding, callback) {
                total += chunk.length;
                if (total > file.size || total > MAX_ARCHIVE_BYTES) return callback(new Error('Размер архива превышает значение в манифесте.'));
                hash.update(chunk);
                callback(null, chunk);
            }
        });
        try {
            await require('stream/promises').pipeline(
                require('stream').Readable.fromWeb(response.body),
                verifier,
                fs.createWriteStream(tempPath, { flags: 'wx' })
            );
            if (total !== file.size || hash.digest('hex').toLowerCase() !== file.sha256.toLowerCase()) {
                throw new Error('Размер или SHA-256 архива не совпадает с манифестом D2PFX.');
            }
            await fs.promises.link(tempPath, target.filePath);
            await fs.promises.rm(tempPath, { force: true });
            return { filePath: target.filePath, fileName: path.basename(target.filePath), alreadyDownloaded: false };
        } catch (error) {
            await fs.promises.rm(tempPath, { force: true }).catch(() => {});
            throw error;
        }
    }

    const crcTable = (() => {
        const table = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            table[n] = c >>> 0;
        }
        return table;
    })();
    function crc32(buffer) {
        let value = 0xffffffff;
        for (let index = 0; index < buffer.length; index++) {
            value = crcTable[(value ^ buffer[index]) & 0xff] ^ (value >>> 8);
        }
        return (value ^ 0xffffffff) >>> 0;
    }

    function parseZip(buffer) {
        if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.length > MAX_ARCHIVE_BYTES) {
            throw new Error('ZIP-архив имеет недопустимый размер.');
        }
        const minimum = Math.max(0, buffer.length - 22 - 65535);
        let eocd = -1;
        for (let offset = buffer.length - 22; offset >= minimum; offset--) {
            if (buffer.readUInt32LE(offset) === 0x06054b50) {
                eocd = offset;
                break;
            }
        }
        if (eocd < 0) throw new Error('В архиве не найдена таблица ZIP.');
        const diskNumber = buffer.readUInt16LE(eocd + 4);
        const centralDisk = buffer.readUInt16LE(eocd + 6);
        const diskEntries = buffer.readUInt16LE(eocd + 8);
        const totalEntries = buffer.readUInt16LE(eocd + 10);
        const centralSize = buffer.readUInt32LE(eocd + 12);
        const centralOffset = buffer.readUInt32LE(eocd + 16);
        const commentLength = buffer.readUInt16LE(eocd + 20);
        if (diskNumber !== 0 || centralDisk !== 0 || diskEntries !== totalEntries ||
            totalEntries > MAX_ZIP_ENTRIES || centralSize === 0xffffffff || centralOffset === 0xffffffff ||
            eocd + 22 + commentLength !== buffer.length || centralOffset + centralSize > eocd) {
            throw new Error('ZIP-архив многотомный, ZIP64 или повреждён.');
        }
        const entries = [];
        let offset = centralOffset;
        let totalUncompressed = 0;
        for (let index = 0; index < totalEntries; index++) {
            if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
                throw new Error('Центральная таблица ZIP повреждена.');
            }
            const madeBy = buffer.readUInt16LE(offset + 4);
            const flags = buffer.readUInt16LE(offset + 8);
            const method = buffer.readUInt16LE(offset + 10);
            const crc = buffer.readUInt32LE(offset + 16);
            const compressedSize = buffer.readUInt32LE(offset + 20);
            const uncompressedSize = buffer.readUInt32LE(offset + 24);
            const nameLength = buffer.readUInt16LE(offset + 28);
            const extraLength = buffer.readUInt16LE(offset + 30);
            const entryCommentLength = buffer.readUInt16LE(offset + 32);
            const startDisk = buffer.readUInt16LE(offset + 34);
            const externalAttributes = buffer.readUInt32LE(offset + 38);
            const localOffset = buffer.readUInt32LE(offset + 42);
            const recordEnd = offset + 46 + nameLength + extraLength + entryCommentLength;
            if (recordEnd > buffer.length || startDisk !== 0 || compressedSize === 0xffffffff ||
                uncompressedSize === 0xffffffff || localOffset === 0xffffffff ||
                (flags & 1) !== 0 || (flags & 0x40) !== 0 || ![0, 8].includes(method)) {
                throw new Error('Архив содержит зашифрованный или неподдерживаемый ZIP-элемент.');
            }
            const rawName = buffer.subarray(offset + 46, offset + 46 + nameLength);
            const name = (flags & 0x800) !== 0 ? rawName.toString('utf8') : rawName.toString('latin1');
            const normalized = name.replace(/\\/g, '/');
            const isDirectory = normalized.endsWith('/');
            const parts = normalized.split('/');
            if (!normalized || normalized.startsWith('/') || /^[a-z]:/i.test(normalized) ||
                parts.some(part => part === '..' || part === '.' || /[\x00-\x1f]/.test(part))) {
                throw new Error('В ZIP-архиве обнаружен небезопасный путь.');
            }
            const osType = (madeBy >>> 8) & 0xff;
            const unixMode = (externalAttributes >>> 16) & 0xf000;
            if (osType === 3 && unixMode === 0xa000) throw new Error('ZIP-архив содержит символическую ссылку.');
            if (!isDirectory) {
                totalUncompressed += uncompressedSize;
                if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED || uncompressedSize > MAX_SINGLE_VPK_BYTES) {
                    throw new Error('Распакованный архив превышает безопасный лимит размера.');
                }
            }
            entries.push({
                name: normalized,
                isDirectory,
                flags,
                method,
                crc,
                compressedSize,
                uncompressedSize,
                localOffset
            });
            offset = recordEnd;
        }
        if (offset > centralOffset + centralSize) throw new Error('Размер центральной таблицы ZIP некорректен.');
        return entries;
    }

    function extractZipEntry(buffer, entry) {
        const offset = entry.localOffset;
        if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== 0x04034b50) {
            throw new Error('Локальный заголовок ZIP повреждён.');
        }
        const flags = buffer.readUInt16LE(offset + 6);
        const method = buffer.readUInt16LE(offset + 8);
        const nameLength = buffer.readUInt16LE(offset + 26);
        const extraLength = buffer.readUInt16LE(offset + 28);
        if (flags !== entry.flags || method !== entry.method) throw new Error('Заголовки ZIP не совпадают.');
        const rawName = buffer.subarray(offset + 30, offset + 30 + nameLength);
        const localName = (flags & 0x800) !== 0 ? rawName.toString('utf8') : rawName.toString('latin1');
        if (localName.replace(/\\/g, '/') !== entry.name) throw new Error('Имя элемента ZIP не совпадает с центральной таблицей.');
        const dataStart = offset + 30 + nameLength + extraLength;
        const dataEnd = dataStart + entry.compressedSize;
        if (dataEnd > buffer.length) throw new Error('Данные ZIP-элемента обрезаны.');
        const compressed = buffer.subarray(dataStart, dataEnd);
        let output;
        try {
            output = entry.method === 0
                ? Buffer.from(compressed)
                : zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
        } catch (_) {
            throw new Error('Не удалось распаковать VPK из ZIP-архива.');
        }
        if (output.length !== entry.uncompressedSize || crc32(output) !== entry.crc) {
            throw new Error('Контрольная сумма ZIP-элемента не совпадает.');
        }
        return output;
    }

    function isValidVpkDirectory(buffer) {
        if (!Buffer.isBuffer(buffer) || buffer.length < 12 || buffer.readUInt32LE(0) !== 0x55aa1234) return false;
        const version = buffer.readUInt32LE(4);
        const treeSize = buffer.readUInt32LE(8);
        const headerSize = version === 1 ? 12 : version === 2 ? 28 : 0;
        return headerSize > 0 && buffer.length >= headerSize && treeSize <= buffer.length - headerSize;
    }

    function readVpkFiles(archiveBuffer) {
        const entries = parseZip(archiveBuffer);
        const candidates = entries.filter(entry => !entry.isDirectory && /\.vpk$/i.test(entry.name));
        if (!candidates.length) return [];
        const extracted = candidates.map(entry => {
            const baseName = entry.name.split('/').pop();
            const data = extractZipEntry(archiveBuffer, entry);
            if (data.length < 1) throw new Error('VPK-файл пустой: ' + baseName);
            return { baseName, data };
        });
        const directoryEntries = extracted.filter(file => /_dir\.vpk$/i.test(file.baseName));
        if (extracted.length === 1 && directoryEntries.length === 0) {
            if (!isValidVpkDirectory(extracted[0].data)) {
                throw new Error('Архив содержит файл .vpk с неизвестным форматом.');
            }
            return [{ fileName: 'dir', data: extracted[0].data }];
        }
        if (directoryEntries.length !== 1) {
            throw new Error('Для установки нужен один VPK-набор с одним файлом *_dir.vpk.');
        }
        const dirFile = directoryEntries[0];
        const match = dirFile.baseName.match(/^(pak\d{2})_dir\.vpk$/i);
        if (!match || !isValidVpkDirectory(dirFile.data)) {
            throw new Error('Файл *_dir.vpk не прошёл проверку формата VPK.');
        }
        const prefix = match[1].toLowerCase();
        const volumes = [];
        for (const file of extracted) {
            if (file === dirFile) continue;
            const volumeMatch = file.baseName.match(/^(pak\d{2})_(\d{3})\.vpk$/i);
            if (!volumeMatch || volumeMatch[1].toLowerCase() !== prefix) {
                throw new Error('Архив содержит дополнительные VPK-файлы, которые нельзя однозначно объединить.');
            }
            volumes.push({ index: Number(volumeMatch[2]), data: file.data });
        }
        volumes.sort((a, b) => a.index - b.index);
        for (let index = 0; index < volumes.length; index++) {
            if (volumes[index].index !== index) throw new Error('В VPK-наборе отсутствует один из томов данных.');
        }
        const result = [{ fileName: 'dir', data: dirFile.data }];
        for (const volume of volumes) result.push({ fileName: String(volume.index).padStart(3, '0'), data: volume.data });
        return result;
    }

    async function readRegistryForTarget(target) {
        const registry = await readRegistry();
        for (const [id, record] of Object.entries(registry.mods)) validateInstalledRecord(id, record, target);
        return registry;
    }

    async function findAvailableSlot(target, registry) {
        const entries = await fs.promises.readdir(target);
        const occupied = new Set();
        for (const name of entries) {
            const match = name.match(/^pak(\d{2})_(?:dir|\d{3})\.vpk$/i);
            if (match) occupied.add(Number(match[1]));
        }
        for (const record of Object.values(registry.mods)) occupied.add(record.slot);
        for (let slot = SKIN_SLOT_START; slot <= SKIN_SLOT_END; slot++) {
            if (!occupied.has(slot)) return slot;
        }
        throw new Error('Свободные слоты модов pak68–pak99 закончились. Удали ненужный мод во вкладке Skin Studio.');
    }

    async function installMod(modId, styleIndex) {
        const operationId = 'skin-' + crypto.randomUUID();
        if (activePackageOperations.size) throw new Error('Другая операция с модами уже выполняется. Дождись её завершения.');
        activePackageOperations.add(operationId);
        let staging = null;
        let journalPath = null;
        let journal = null;
        let movedFiles = [];
        let target = null;
        let installedRecord = null;
        let transactionCommitted = false;
        try {
            const selection = await getMod(modId, styleIndex);
            let dotaPath = getDotaPath();
            if (!dotaPath) {
                const found = await findDotaInstallation();
                if (!found.success) throw new Error(found.message || 'Dota 2 не найдена.');
                dotaPath = getDotaPath();
            }
            const language = getActiveDotaLanguage();
            if (language !== 'russian') {
                throw new Error('Автоматическая установка модов пока поддерживает только русскую папку Dota 2 (dota_russian).');
            }
            target = resolveInstallDirectory(language);
            await assertDotaCanBeModified();
            await assertSafeInstallDirectory(target);

            const registry = await readRegistryForTarget(target);
            if (registry.mods[selection.mod.id]) {
                throw new Error('Этот мод уже установлен. Сначала удали его или выбери другой вариант.');
            }
            const downloaded = await downloadArchive(selection.variant.release);
            const archiveStat = await fs.promises.lstat(downloaded.filePath);
            if (!archiveStat.isFile() || archiveStat.isSymbolicLink() || archiveStat.size > MAX_ARCHIVE_BYTES) {
                throw new Error('Скачанный архив не прошёл проверку файла.');
            }
            const archiveBuffer = await fs.promises.readFile(downloaded.filePath);
            if (sha256Buffer(archiveBuffer) !== selection.variant.release.sha256.toLowerCase()) {
                throw new Error('Архив в папке загрузок изменён после скачивания. Скачай его заново.');
            }
            const vpkFiles = readVpkFiles(archiveBuffer);
            if (!vpkFiles.length) {
                return {
                    success: false,
                    downloaded: true,
                    downloadPath: downloaded.filePath,
                    message: 'Архив скачан, но внутри не найден VPK. Он сохранён в папке загрузок; автоматическая установка этого типа архива пока не поддерживается.'
                };
            }

            await assertDotaCanBeModified();
            await assertSafeInstallDirectory(target);
            if (getActiveDotaLanguage() !== language) throw new Error('Язык Dota 2 изменился во время загрузки. Установка отменена.');
            const slot = await findAvailableSlot(target, registry);
            const tx = crypto.randomUUID();
            staging = path.join(target, '.tempest-skin-staging-' + tx);
            journalPath = path.join(transactionDirectory, tx + '.json');
            const installFiles = vpkFiles.map(file => {
                const fileName = 'pak' + slot + '_' + file.fileName + '.vpk';
                return { fileName, sha256: sha256Buffer(file.data), data: file.data };
            });
            journal = {
                id: tx,
                operation: 'install',
                status: 'staging',
                modId: selection.mod.id,
                targetDirectory: target,
                stagingDirectory: staging,
                slot,
                files: installFiles.map(file => ({ fileName: file.fileName, sha256: file.sha256, moved: false })),
                createdAt: new Date().toISOString()
            };
            await ensureDirectories();
            await writeJsonAtomic(journalPath, journal);
            await fs.promises.mkdir(staging, { recursive: false });
            for (const file of installFiles) {
                const stagePath = path.join(staging, file.fileName);
                await fs.promises.writeFile(stagePath, file.data, { flag: 'wx' });
                if (sha256Buffer(await fs.promises.readFile(stagePath)) !== file.sha256) {
                    throw new Error('Не удалось проверить подготовленный VPK-файл.');
                }
            }
            journal.status = 'installing';
            await writeJsonAtomic(journalPath, journal);
            for (let index = 0; index < installFiles.length; index++) {
                const file = installFiles[index];
                const finalPath = path.join(target, file.fileName);
                try {
                    await fs.promises.lstat(finalPath);
                    throw new Error('Слот pak' + slot + ' уже занят файлом ' + file.fileName + '. Установка остановлена.');
                } catch (error) {
                    if (error.code !== 'ENOENT') throw error;
                }
                const stagedPath = path.join(staging, file.fileName);
                await fs.promises.link(stagedPath, finalPath);
                movedFiles.push({ fileName: file.fileName, sha256: file.sha256 });
                await fs.promises.rm(stagedPath, { force: true });
                journal.files[index].moved = true;
                await writeJsonAtomic(journalPath, journal);
            }
            const record = {
                id: selection.mod.id,
                name: selection.mod.name,
                category: selection.mod.category,
                categoryName: selection.mod.categoryName,
                author: selection.mod.author,
                styleLabel: selection.variant.label,
                slot,
                targetDirectory: target,
                transactionId: tx,
                archiveName: downloaded.fileName,
                installedAt: new Date().toISOString(),
                files: installFiles.map(file => ({ fileName: file.fileName, sha256: file.sha256 }))
            };
            installedRecord = record;
            registry.mods[selection.mod.id] = record;
            await writeJsonAtomic(registryPath, registry);
            transactionCommitted = true;
            journal.status = 'committed';
            await writeJsonAtomic(journalPath, journal);
            await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
            await fs.promises.rm(journalPath, { force: true }).catch(() => {});
            return { success: true, record };
        } catch (error) {
            if (transactionCommitted && installedRecord) {
                if (staging) await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
                await fs.promises.rm(journalPath, { force: true }).catch(() => {});
                return { success: true, record: installedRecord, message: 'Мод установлен. Все игровые файлы проверены.' };
            }
            if (!transactionCommitted && target && movedFiles.length) {
                const rollbackErrors = [];
                for (const file of movedFiles.reverse()) {
                    try {
                        const finalPath = path.join(target, file.fileName);
                        const stat = await fs.promises.lstat(finalPath);
                        if (!stat.isFile() || stat.isSymbolicLink() ||
                            sha256Buffer(await fs.promises.readFile(finalPath)) !== file.sha256) {
                            throw new Error('Файл изменён извне; автоматическое удаление запрещено.');
                        }
                        await fs.promises.rm(finalPath, { force: true });
                    } catch (rollbackError) {
                        if (rollbackError.code !== 'ENOENT') rollbackErrors.push(file.fileName + ': ' + rollbackError.message);
                    }
                }
                if (rollbackErrors.length) {
                    if (journal) {
                        journal.status = 'rollback_failed';
                        journal.rollbackErrors = rollbackErrors;
                        await writeJsonAtomic(journalPath, journal).catch(() => {});
                    }
                    throw new Error('Установка отменена, но откат требует внимания: ' + rollbackErrors.join('; '));
                }
            }
            if (staging) await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
            if (journalPath && !transactionCommitted) await fs.promises.rm(journalPath, { force: true }).catch(() => {});
            throw error;
        } finally {
            activePackageOperations.delete(operationId);
        }
    }

    async function removeMod(modId) {
        const operationId = 'skin-' + crypto.randomUUID();
        if (activePackageOperations.size) throw new Error('Другая операция с модами уже выполняется. Дождись её завершения.');
        activePackageOperations.add(operationId);
        let rollbackDirectory = null;
        let journalPath = null;
        const moved = [];
        let registryCommitted = false;
        try {
            if (typeof modId !== 'string' || !/^[a-f0-9]{24}$/.test(modId)) throw new Error('Некорректный идентификатор установленного мода.');
            let dotaPath = getDotaPath();
            if (!dotaPath) {
                const found = await findDotaInstallation();
                if (!found.success) throw new Error(found.message || 'Dota 2 не найдена.');
                dotaPath = getDotaPath();
            }
            const language = getActiveDotaLanguage();
            if (language !== 'russian') throw new Error('Удаление модов пока доступно только при выбранном русском языке Dota 2.');
            const target = resolveInstallDirectory(language);
            await assertDotaCanBeModified();
            await assertSafeInstallDirectory(target);
            const registry = await readRegistryForTarget(target);
            const record = registry.mods[modId];
            if (!record) return { success: true, alreadyRemoved: true, message: 'Этот мод не числится установленным.' };
            const operations = [];
            for (const file of record.files) {
                const currentPath = path.join(target, file.fileName);
                try {
                    const stat = await fs.promises.lstat(currentPath);
                    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Файл ' + file.fileName + ' не является обычным файлом.');
                    const hash = sha256Buffer(await fs.promises.readFile(currentPath));
                    if (hash !== file.sha256.toLowerCase()) {
                        throw new Error('Файл ' + file.fileName + ' изменён после установки. Он оставлен без изменений.');
                    }
                    operations.push({ fileName: file.fileName, currentPath, sha256: hash });
                } catch (error) {
                    if (error.code === 'ENOENT') continue;
                    throw error;
                }
            }
            const tx = crypto.randomUUID();
            rollbackDirectory = path.join(target, '.tempest-skin-remove-' + tx);
            journalPath = path.join(transactionDirectory, tx + '.json');
            const journal = {
                id: tx, operation: 'remove', status: 'removing', modId,
                targetDirectory: target, rollbackDirectory,
                files: operations.map(file => ({ fileName: file.fileName, sha256: file.sha256, moved: false }))
            };
            await ensureDirectories();
            await writeJsonAtomic(journalPath, journal);
            await fs.promises.mkdir(rollbackDirectory, { recursive: false });
            for (let index = 0; index < operations.length; index++) {
                const file = operations[index];
                const backupPath = path.join(rollbackDirectory, file.fileName);
                await fs.promises.rename(file.currentPath, backupPath);
                moved.push(file);
                const backupStat = await fs.promises.lstat(backupPath);
                if (!backupStat.isFile() || backupStat.isSymbolicLink() || sha256Buffer(await fs.promises.readFile(backupPath)) !== file.sha256) {
                    throw new Error('Файл ' + file.fileName + ' изменился во время удаления; исходник будет возвращён.');
                }
                journal.files[index].moved = true;
                await writeJsonAtomic(journalPath, journal);
            }
            delete registry.mods[modId];
            await writeJsonAtomic(registryPath, registry);
            registryCommitted = true;
            journal.status = 'committed';
            await writeJsonAtomic(journalPath, journal);
            await fs.promises.rm(rollbackDirectory, { recursive: true, force: true }).catch(() => {});
            await fs.promises.rm(journalPath, { force: true }).catch(() => {});
            return { success: true, removedFiles: operations.map(file => file.fileName), message: 'Мод удалён. Остальные файлы Dota 2 не затронуты.' };
        } catch (error) {
            if (registryCommitted) {
                if (rollbackDirectory) await fs.promises.rm(rollbackDirectory, { recursive: true, force: true }).catch(() => {});
                if (journalPath) await fs.promises.rm(journalPath, { force: true }).catch(() => {});
                return { success: true, removedFiles: moved.map(file => file.fileName), message: 'Мод удалён. Остальные файлы Dota 2 не затронуты.' };
            }
            const rollbackErrors = [];
            for (const file of moved.reverse()) {
                try {
                    const rollbackPath = path.join(rollbackDirectory, file.fileName);
                    const currentPath = file.currentPath;
                    try {
                        await fs.promises.lstat(currentPath);
                        throw new Error('Путь снова занят; резервный файл оставлен в ' + rollbackPath);
                    } catch (statError) {
                        if (statError.code !== 'ENOENT') throw statError;
                    }
                    await fs.promises.rename(rollbackPath, currentPath);
                } catch (rollbackError) {
                    rollbackErrors.push(file.fileName + ': ' + rollbackError.message);
                }
            }
            if (!rollbackErrors.length) {
                if (rollbackDirectory) await fs.promises.rm(rollbackDirectory, { recursive: true, force: true }).catch(() => {});
                if (journalPath) await fs.promises.rm(journalPath, { force: true }).catch(() => {});
            } else if (journalPath) {
                await writeJsonAtomic(journalPath, {
                    id: path.basename(journalPath, '.json'), operation: 'remove',
                    status: 'rollback_failed', rollbackDirectory, rollbackErrors
                }).catch(() => {});
                throw new Error('Удаление отменено, но откат требует внимания: ' + rollbackErrors.join('; '));
            }
            throw error;
        } finally {
            activePackageOperations.delete(operationId);
        }
    }

    async function listInstalled() {
        let dotaPath = getDotaPath();
        if (!dotaPath) {
            const found = await findDotaInstallation();
            if (!found.success) return [];
            dotaPath = getDotaPath();
        }
        const language = getActiveDotaLanguage();
        if (language !== 'russian') return [];
        const target = resolveInstallDirectory(language);
        const registry = await readRegistryForTarget(target);
        return Object.values(registry.mods).map(record => ({
            id: record.id,
            name: record.name,
            categoryName: record.categoryName,
            author: record.author,
            styleLabel: record.styleLabel,
            slot: record.slot,
            installedAt: record.installedAt,
            fileCount: record.files.length
        })).sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    }

    registerIpcHandler('skinStudio:getCatalog', async (_event, input) => {
        try {
            const catalog = await loadCatalog(input?.refresh === true);
            return { success: true, ...catalog, cached: false };
        } catch (error) {
            console.error('Skin Studio: не удалось загрузить каталог:', error);
            return { success: false, message: error.message || 'Не удалось загрузить каталог D2PFX.' };
        }
    });
    registerIpcHandler('skinStudio:getInstalled', async () => {
        try { return { success: true, mods: await listInstalled() }; }
        catch (error) { return { success: false, message: error.message || 'Не удалось прочитать список установленных модов.' }; }
    });
    registerIpcHandler('skinStudio:download', async (_event, input) => {
        try {
            const selection = await getMod(input?.modId, input?.styleIndex);
            const result = await downloadArchive(selection.variant.release);
            return { success: true, ...result, message: result.alreadyDownloaded ? 'Архив уже находится в папке загрузок.' : 'Архив скачан и проверен по SHA-256.' };
        } catch (error) {
            console.error('Skin Studio download:', error);
            return { success: false, message: error.message || 'Не удалось скачать мод.' };
        }
    });
    registerIpcHandler('skinStudio:install', async (_event, input) => {
        try { return await installMod(input?.modId, input?.styleIndex); }
        catch (error) {
            console.error('Skin Studio install:', error);
            return { success: false, message: error.message || 'Не удалось установить мод.' };
        }
    });
    registerIpcHandler('skinStudio:remove', async (_event, input) => {
        try { return await removeMod(input?.modId); }
        catch (error) {
            console.error('Skin Studio remove:', error);
            return { success: false, message: error.message || 'Не удалось удалить мод.' };
        }
    });
    registerIpcHandler('skinStudio:openDownloads', async () => {
        await ensureDirectories();
        const error = await openPath(downloadsDirectory);
        return error ? { success: false, message: error } : { success: true };
    });

    return {
        recover: async () => {
            await ensureDirectories();
            const files = await fs.promises.readdir(transactionDirectory);
            for (const fileName of files.filter(name => /^[a-f0-9-]{36}\.json$/i.test(name))) {
                const journalPath = path.join(transactionDirectory, fileName);
                try {
                    const journal = JSON.parse(await fs.promises.readFile(journalPath, 'utf8'));
                    const transactionId = path.basename(journalPath, '.json');
                    if (!isPlainObject(journal) || !['install', 'remove'].includes(journal.operation) ||
                        typeof journal.targetDirectory !== 'string' || !Array.isArray(journal.files) ||
                        !/^[a-f0-9-]{36}$/i.test(transactionId) || journal.id !== transactionId || journal.files.length > 128) {
                        throw new Error('Повреждён журнал Skin Studio.');
                    }
                    const expected = getActiveDotaLanguage() === 'russian' ? resolveInstallDirectory('russian') : null;
                    if (!expected || path.resolve(journal.targetDirectory).toLowerCase() !== path.resolve(expected).toLowerCase()) {
                        throw new Error('Путь журнала Skin Studio не совпадает с папкой игры.');
                    }
                    await assertSafeInstallDirectory(expected);
                    const expectedStaging = path.join(expected, '.tempest-skin-staging-' + transactionId);
                    const expectedRollback = path.join(expected, '.tempest-skin-remove-' + transactionId);
                    if (journal.operation === 'install' && path.resolve(journal.stagingDirectory || '').toLowerCase() !== expectedStaging.toLowerCase()) {
                        throw new Error('Путь staging в журнале Skin Studio недопустим.');
                    }
                    if (journal.operation === 'remove' && path.resolve(journal.rollbackDirectory || '').toLowerCase() !== expectedRollback.toLowerCase()) {
                        throw new Error('Путь rollback в журнале Skin Studio недопустим.');
                    }
                    if (journal.rollbackDirectory && path.resolve(journal.rollbackDirectory).toLowerCase() !== expectedRollback.toLowerCase()) {
                        throw new Error('Путь rollback в журнале Skin Studio недопустим.');
                    }
                    if (journal.operation === 'remove') {
                        try {
                            const rollbackStat = await fs.promises.lstat(expectedRollback);
                            if (!rollbackStat.isDirectory() || rollbackStat.isSymbolicLink()) throw new Error('Папка rollback Skin Studio является ссылкой или не является каталогом.');
                            const realRollback = await fs.promises.realpath(expectedRollback);
                            if (path.resolve(realRollback).toLowerCase() !== path.resolve(expectedRollback).toLowerCase()) throw new Error('Обнаружен перенаправленный путь rollback Skin Studio.');
                        } catch (error) {
                            if (error.code !== 'ENOENT') throw error;
                        }
                    }
                    const currentRegistry = await readRegistry();
                    const installedRecord = typeof journal.modId === 'string' ? currentRegistry.mods[journal.modId] : null;
                    if (journal.operation === 'install' && installedRecord && installedRecord.transactionId === journal.id) {
                        await fs.promises.rm(expectedStaging, { recursive: true, force: true }).catch(() => {});
                        await fs.promises.rm(expectedRollback, { recursive: true, force: true }).catch(() => {});
                        await fs.promises.rm(journalPath, { force: true });
                        continue;
                    }
                    if (journal.operation === 'remove' && !installedRecord) {
                        await fs.promises.rm(expectedRollback, { recursive: true, force: true }).catch(() => {});
                        await fs.promises.rm(journalPath, { force: true });
                        continue;
                    }
                    if (journal.operation === 'install') {
                        for (const file of journal.files) {
                            if (!isPlainObject(file) || file.moved !== true) continue;
                            if (typeof file.fileName !== 'string' || !/^pak(?:6[89]|[7-9]\d)_(?:dir|\d{3})\.vpk$/i.test(file.fileName) || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(file.sha256)) {
                                throw new Error('Файл в журнале Skin Studio не прошёл проверку.');
                            }
                            const finalPath = path.join(expected, file.fileName);
                            try {
                                const stat = await fs.promises.lstat(finalPath);
                                if (!stat.isFile() || stat.isSymbolicLink() ||
                                    sha256Buffer(await fs.promises.readFile(finalPath)) !== file.sha256) {
                                    throw new Error('Файл ' + file.fileName + ' изменён; восстановление остановлено.');
                                }
                                await fs.promises.rm(finalPath, { force: true });
                            } catch (error) {
                                if (error.code !== 'ENOENT') throw error;
                            }
                        }
                    } else if (journal.operation === 'remove' && typeof journal.rollbackDirectory === 'string') {
                        for (const file of journal.files) {
                            if (!isPlainObject(file) || typeof file.fileName !== 'string' || !/^pak(?:6[89]|[7-9]\d)_(?:dir|\d{3})\.vpk$/i.test(file.fileName) || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(file.sha256)) {
                                throw new Error('Файл в журнале Skin Studio не прошёл проверку.');
                            }
                            const backupPath = path.join(expectedRollback, file.fileName);
                            try {
                                const backupStat = await fs.promises.lstat(backupPath);
                                if (!backupStat.isFile() || backupStat.isSymbolicLink() || sha256Buffer(await fs.promises.readFile(backupPath)) !== file.sha256) {
                                    throw new Error('Rollback-файл ' + file.fileName + ' не прошёл проверку хеша.');
                                }
                                const finalPath = path.join(expected, file.fileName);
                                try {
                                    await fs.promises.lstat(finalPath);
                                    throw new Error('Путь ' + file.fileName + ' занят; резервный файл оставлен.');
                                } catch (error) {
                                    if (error.code !== 'ENOENT') throw error;
                                }
                                await fs.promises.rename(backupPath, finalPath);
                            } catch (error) {
                                if (error.code !== 'ENOENT') throw error;
                            }
                        }
                        await fs.promises.rm(expectedRollback, { recursive: true, force: true });
                    }
                    await fs.promises.rm(expectedStaging, { recursive: true, force: true }).catch(() => {});
                    await fs.promises.rm(journalPath, { force: true });
                } catch (error) {
                    console.error('Skin Studio: автоматическое восстановление остановлено:', error);
                }
            }
        }
    };
}

module.exports = { createSkinStudio };
