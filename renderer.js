'use strict';

// ==========================================
// TEMPESTCORE — RENDERER
// ==========================================

const $ = id => document.getElementById(id);
function setText(id, value) { const el = $(id); if (el) el.textContent = value; }
function setDisabled(id, disabled) { const el = $(id); if (el) el.disabled = Boolean(disabled); }
function setWidth(id, value) { const el = $(id); if (el) el.style.width = `${Math.max(0, Math.min(100, Number(value) || 0))}%`; }
function errorMessage(error, fallback = 'Произошла ошибка.') { return error && typeof error.message === 'string' && error.message ? error.message : fallback; }

// NAVIGATION
for (const link of document.querySelectorAll('nav a[data-page]')) {
    link.addEventListener('click', event => {
        event.preventDefault();
        const pageName = link.dataset.page;
        const target = $(pageName);
        if (!target) return;
        document.querySelectorAll('.page').forEach(page => page.classList.remove('active-page'));
        target.classList.add('active-page');
        document.querySelectorAll('nav a').forEach(item => item.classList.remove('active'));
        link.classList.add('active');
        if (pageName === 'optimizer') loadCatalog();
        if (pageName === 'statistics') loadStatistics();
    });
}

// CLOCK
function updateClock() {
    const clock = $('clock'), date = $('date');
    if (!clock || !date) return;
    const now = new Date();
    clock.textContent = now.toLocaleTimeString('ru-RU');
    date.textContent = now.toLocaleDateString('ru-RU', { day: '2-digit', month: 'long', year: 'numeric' });
}
updateClock();
setInterval(updateClock, 1000);

// SYSTEM MONITOR
function formatGB(bytes) { const n = Number(bytes); return Number.isFinite(n) ? (n / (1024 ** 3)).toFixed(1) : '--'; }
let systemUpdateRunning = false;
async function updateSystem() {
    if (systemUpdateRunning) return;
    systemUpdateRunning = true;
    try {
        const info = await window.tempest.getSystemInfo();
        if (!info || typeof info !== 'object') throw new Error('Некорректный ответ мониторинга.');
        setText('cpuUsage', Number.isFinite(Number(info.cpuUsage)) ? `${Math.round(info.cpuUsage)}%` : '--%');
        setWidth('cpuBar', info.cpuUsage);
        setText('gpuUsage', info.gpuUsage == null ? '--%' : `${info.gpuUsage}%`);
        setWidth('gpuBar', info.gpuUsage);
        setText('gpuTemp', info.gpuTemperature == null ? '-- °C' : `${info.gpuTemperature} °C`);
        setWidth('gpuTempBar', info.gpuTemperature);
        const ramUsed = formatGB(info.ramUsed), ramTotal = formatGB(info.ramTotal);
        setText('ramUsage', `${ramUsed} / ${ramTotal} GB`);
        setWidth('ramBar', Number(info.ramTotal) > 0 ? Number(info.ramUsed) / Number(info.ramTotal) * 100 : 0);
        if (info.vramUsed != null && info.vramTotal != null) {
            setText('vramUsage', `${(info.vramUsed / 1024).toFixed(1)} / ${(info.vramTotal / 1024).toFixed(1)} GB`);
            setWidth('vramBar', info.vramTotal > 0 ? info.vramUsed / info.vramTotal * 100 : 0);
        } else { setText('vramUsage', '-- / -- GB'); setWidth('vramBar', 0); }
        setText('monitorStatus', `${info.gpuName || 'GPU не определён'} | Обновление каждые 2 секунды`);
    } catch (error) { setText('monitorStatus', 'Ошибка получения системных данных'); console.error('Ошибка мониторинга:', error); }
    finally { systemUpdateRunning = false; }
}
updateSystem();
setInterval(updateSystem, 2000);

// OPTIMIZATION CATALOG
let catalogLoading = false;
const activePackageOperations = new Set();
function setCatalogStatus(message, success = null) {
    setText('catalogStatus', message);
    const dot = $('catalogDot');
    if (dot) dot.style.background = success === true ? '#55c98b' : success === false ? '#e06c75' : '#888899';
}
function formatFileSize(bytes) {
    const size = Number(bytes);
    if (!Number.isFinite(size) || size <= 0) return 'Размер неизвестен';
    if (size >= 1024 ** 3) return `${(size / (1024 ** 3)).toFixed(2)} GB`;
    if (size >= 1024 ** 2) return `${(size / (1024 ** 2)).toFixed(1)} MB`;
    if (size >= 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${size} B`;
}
function validatePackage(pkg) {
    if (!pkg || typeof pkg.id !== 'string') return false;
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(pkg.id)) return false;
    if (pkg.id === '.' || pkg.id === '..' || pkg.id.endsWith('.') || pkg.id.endsWith(' ')) return false;
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(pkg.id.split('.')[0])) return false;
    return true;
}
function createNote(className, text) { const el = document.createElement('p'); el.className = className; el.textContent = text; return el; }
function setPackageControls(card, state) {
    const install = card.querySelector('[data-action="install"]');
    const remove = card.querySelector('[data-action="remove"]');
    if (!install || !remove) return;
    const busy = activePackageOperations.has(card.dataset.packageId);
    if (busy) { install.disabled = true; remove.disabled = true; return; }
    const status = state?.status;
    if (!state || state.success === false || status === 'registry_error') {
        install.disabled = true; install.textContent = 'Проверка недоступна'; remove.disabled = true; remove.hidden = true; return;
    }
    if (status === 'installed' || status === 'catalog_mismatch') { install.disabled = true; install.textContent = status === 'installed' ? 'Оптимизация установлена' : 'Установлена предыдущая версия'; remove.disabled = false; remove.hidden = false; remove.textContent = 'Удалить'; return; }
    if (status === 'legacy_installed') { install.disabled = true; install.textContent = 'Установлено (legacy)'; remove.disabled = false; remove.hidden = false; remove.textContent = 'Удалить безопасно'; return; }
    if (status === 'modified_review') { install.disabled = true; install.textContent = 'Файлы изменены'; remove.disabled = false; remove.hidden = false; remove.textContent = 'Удалить безопасно'; return; }
    if (['stale', 'stale_missing', 'legacy_missing', 'legacy_review', 'stale_review'].includes(status)) { install.disabled = true; install.textContent = 'Версия устарела'; remove.disabled = false; remove.hidden = false; remove.textContent = 'Удалить безопасно'; return; }
    if (['missing', 'partial', 'catalog_mismatch_partial'].includes(status)) { install.disabled = true; install.textContent = 'Требуется удаление'; remove.disabled = false; remove.hidden = false; remove.textContent = 'Удалить'; return; }
    if (status === 'not_installed') { install.disabled = false; install.textContent = 'Установить высокую оптимизацию'; remove.disabled = true; remove.hidden = true; return; }
    install.disabled = true; install.textContent = 'Требуется проверка'; remove.disabled = false; remove.hidden = false; remove.textContent = 'Удалить';
}
async function refreshPackageStatus(pkg, card) {
    const status = card.querySelector('[data-role="package-status"]');
    try {
        const result = await window.tempest.getPackageStatus(pkg.id);
        if (!result || result.success !== true) throw new Error(result?.message || 'Не удалось проверить установку.');
        status.textContent = result.message || 'Статус проверен';
        status.dataset.status = result.status || 'unknown';
        setPackageControls(card, result);
        return result;
    } catch (error) {
        status.textContent = `Ошибка проверки: ${errorMessage(error)}`; status.dataset.status = 'error';
        setPackageControls(card, null); console.error(`Ошибка проверки пакета ${pkg.id}:`, error); return null;
    }
}
async function runPackageAction(pkg, card, action) {
    if (!validatePackage(pkg) || activePackageOperations.has(pkg.id)) return;
    if (action === 'remove') {
        const currentStatus = card.querySelector('[data-role="package-status"]')?.dataset.status;
        const safeOnly = ['legacy_installed', 'legacy_missing', 'legacy_review', 'stale', 'stale_missing', 'stale_review', 'modified_review', 'missing', 'partial', 'catalog_mismatch_partial'].includes(currentStatus);
        const question = safeOnly
            ? `Удалить оптимизацию «${pkg.name || pkg.id}» без применения старых резервных копий? После удаления запусти проверку целостности Dota 2 в Steam.`
            : `Удалить оптимизацию «${pkg.name || pkg.id}» и восстановить исходные файлы текущей версии?`;
        if (!window.confirm(question)) return;
    }
    activePackageOperations.add(pkg.id);
    const install = card.querySelector('[data-action="install"]'), remove = card.querySelector('[data-action="remove"]');
    const status = card.querySelector('[data-role="package-status"]');
    install.disabled = true; remove.disabled = true;
    install.textContent = action === 'install' ? 'Установка...' : 'Установить высокую оптимизацию';
    remove.textContent = action === 'remove' ? 'Удаление...' : 'Удалить оптимизацию';
    try {
        status.textContent = action === 'install' ? 'Подготовка и проверка файлов пакета...' : 'Проверка файлов и безопасное удаление...';
        const result = action === 'install' ? await window.tempest.downloadPackage(pkg.id) : await window.tempest.removePackage(pkg.id);
        if (!result || result.success !== true) throw new Error(result?.message || (action === 'install' ? 'Не удалось установить пакет.' : 'Не удалось удалить пакет.'));
        status.textContent = result.message || (action === 'install' ? 'Пакет успешно установлен.' : 'Пакет удалён.');
    } catch (error) { status.textContent = errorMessage(error, action === 'install' ? 'Ошибка установки.' : 'Ошибка удаления.'); console.error(`Ошибка операции ${action} для ${pkg.id}:`, error); }
    finally {
        activePackageOperations.delete(pkg.id);
        install.textContent = 'Установить высокую оптимизацию'; remove.textContent = 'Удалить оптимизацию';
        await refreshPackageStatus(pkg, card);
    }
}
function renderPackages(packages) {
    const container = $('catalogPackages'); if (!container) return;
    container.replaceChildren(); setText('packageCount', packages.length ? '1 PROFILE' : 'UNAVAILABLE');
    if (!packages.length) {
        const empty = document.createElement('div'); empty.className = 'empty-state';
        const title = document.createElement('strong'); title.textContent = 'Каталог пока пуст';
        const desc = document.createElement('p'); desc.textContent = 'Доступных оптимизаций пока нет.';
        empty.append(title, desc); container.appendChild(empty); return;
    }
    for (const pkg of packages) {
        const card = document.createElement('article'); card.className = 'panel package-card';
        const valid = validatePackage(pkg); if (valid) card.dataset.packageId = pkg.id;
        const heading = document.createElement('div'); heading.className = 'panel-heading';
        const name = document.createElement('h2'); name.textContent = pkg.name || pkg.id || 'Без названия';
        const version = document.createElement('span'); version.className = 'tag'; version.textContent = `v${pkg.version || '—'}`;
        heading.append(name, version);
        const description = createNote('package-description', pkg.description || 'Описание отсутствует.');
        const parts = Array.isArray(pkg.parts) ? pkg.parts : [];
        const total = parts.reduce((sum, part) => sum + (Number(part.size) || 0), 0);
        const details = createNote('note package-details', `Размер комплекта: ${formatFileSize(total)} | VPK-файлов: ${parts.length}`);
        const status = createNote('note package-status', valid ? 'Проверка установки...' : 'Некорректный пакет');
        status.dataset.role = 'package-status';
        const actions = document.createElement('div'); actions.className = 'package-actions';
        const install = document.createElement('button'); install.className = 'primary-button'; install.dataset.action = 'install'; install.textContent = valid ? 'Проверка...' : 'Некорректный пакет'; install.disabled = true;
        const remove = document.createElement('button'); remove.className = 'secondary-button'; remove.dataset.action = 'remove'; remove.textContent = 'Удалить оптимизацию'; remove.hidden = true; remove.disabled = true;
        if (valid) { install.addEventListener('click', () => runPackageAction(pkg, card, 'install')); remove.addEventListener('click', () => runPackageAction(pkg, card, 'remove')); }
        actions.append(install, remove); card.append(heading, description, details, status, actions); container.appendChild(card);
        if (valid) refreshPackageStatus(pkg, card);
    }
}
async function loadCatalog(forceRefresh = false) {
    if (catalogLoading) return;
    catalogLoading = true;
    const button = $('refreshCatalog'); if (button) { button.disabled = true; button.textContent = 'Загрузка...'; }
    setCatalogStatus(forceRefresh ? 'Обновление каталога с GitHub...' : 'Подключение к GitHub...');
    try {
        const result = forceRefresh ? await window.tempest.refreshCatalog() : await window.tempest.getCatalog();
        if (!result || result.success !== true) throw new Error(result?.message || 'Не удалось загрузить каталог.');
        setText('catalogVersion', `VERSION ${result.catalogVersion || '--'}`);
        setText('catalogUpdated', result.updatedAt ? `Последнее обновление: ${result.updatedAt}` : 'Дата обновления неизвестна');
        const packages = Array.isArray(result.packages) ? result.packages : [];
        const profile = packages.find(pkg => pkg.id === 'minify-ru-1.0.0');
        renderPackages(profile ? [profile] : []);
        setCatalogStatus(result.warning || (result.cached ? 'Используется сохранённая копия каталога; обновление с GitHub не подтверждено.' : 'Каталог успешно обновлён с GitHub'), result.cached ? null : true);
    } catch (error) {
        console.error('Ошибка каталога:', error); setCatalogStatus(errorMessage(error, 'Ошибка подключения к GitHub'), false);
        setText('catalogVersion', 'OFFLINE'); setText('catalogUpdated', 'Проверь подключение к интернету и попробуй снова.');
        const container = $('catalogPackages');
        if (container) { container.replaceChildren(); const empty = document.createElement('div'); empty.className = 'empty-state'; const title = document.createElement('strong'); title.textContent = 'Не удалось загрузить каталог'; const desc = document.createElement('p'); desc.textContent = 'TempestCore не получил данные от GitHub.'; empty.append(title, desc); container.appendChild(empty); }
    } finally { catalogLoading = false; if (button) { button.disabled = false; button.textContent = 'Обновить каталог'; } }
}
const refreshCatalogButton = $('refreshCatalog');
if (refreshCatalogButton) refreshCatalogButton.addEventListener('click', () => loadCatalog(true));

// LAUNCHER
function setLauncherStatus(message, success = null) {
    setText('launcherStatus', message);
    if (success !== null) {
        const color = success ? '#55c98b' : '#888899';
        const launcherDot = $('launcherDot'), gameDot = $('gameDot');
        if (launcherDot) launcherDot.style.background = color;
        if (gameDot) gameDot.style.background = color;
        setText('steamStatus', success ? 'Steam / Dota 2 доступны' : 'Dota 2 не обнаружена');
        setText('gameStatus', success ? 'Игра установлена' : 'Не найдена');
    }
}
async function checkDotaVersion() {
    const button = $('checkVersion'); if (button) { button.disabled = true; button.textContent = 'Проверка...'; }
    try {
        const result = await window.tempest.checkDotaVersion();
        if (result?.success) { setText('buildId', result.clientVersion ?? 'Неизвестен'); setText('dashboardBuild', `ClientVersion ${result.clientVersion ?? '—'}`); }
        else { setText('buildId', result?.message || 'Не удалось определить'); setText('dashboardBuild', 'Не проверено'); }
        return result;
    } catch (error) { console.error('Ошибка проверки версии:', error); setText('buildId', 'Ошибка проверки'); setText('dashboardBuild', 'Не проверено'); return { success: false, message: errorMessage(error, 'Ошибка проверки версии.') }; }
    finally { if (button) { button.disabled = false; button.textContent = 'Проверить версию'; } }
}
async function findDota() {
    const button = $('findDota'); if (button) { button.disabled = true; button.textContent = 'Поиск...'; }
    setLauncherStatus('Ищем установленную игру...');
    try {
        const result = await window.tempest.findDota();
        if (result?.success) {
            setLauncherStatus('Dota 2 успешно обнаружена.', true); setText('gamePath', result.path || 'Путь не определён');
            const pathEl = $('gamePath'); if (pathEl) pathEl.title = result.path || '';
            setDisabled('launchDota', false); setDisabled('openDotaFolder', false); await checkDotaVersion();
        } else {
            setLauncherStatus(result?.message || 'Dota 2 не найдена. Проверь установку Steam.', false); setText('gamePath', 'Не определён');
            const pathEl = $('gamePath'); if (pathEl) pathEl.title = '';
            setText('buildId', 'Неизвестен'); setText('dashboardBuild', 'Не проверено'); setDisabled('launchDota', true);
        }
    } catch (error) { console.error('Ошибка поиска Dota 2:', error); setLauncherStatus(`Ошибка поиска: ${errorMessage(error)}`, false); setDisabled('launchDota', true); }
    finally { if (button) { button.disabled = false; button.textContent = 'Найти Dota 2'; } }
}
async function openDotaFolder() {
    const button = $('openDotaFolder');
    if (button) { button.disabled = true; button.textContent = 'Открываем...'; }
    try {
        await window.tempest.openDotaFolder();
    } catch (error) {
        setLauncherStatus(errorMessage(error, 'Не удалось открыть папку игры.'), false);
    } finally {
        if (button) { button.disabled = false; button.textContent = 'Открыть папку игры'; }
    }
}
const findDotaButton = $('findDota'); if (findDotaButton) findDotaButton.addEventListener('click', findDota);
$('openDotaFolder')?.addEventListener('click', openDotaFolder);
const launchDotaButton = $('launchDota');
if (launchDotaButton) launchDotaButton.addEventListener('click', async () => {
    launchDotaButton.disabled = true; launchDotaButton.textContent = 'Запуск...'; setLauncherStatus('Отправляем запрос на запуск через Steam...');
    try { const result = await window.tempest.launchDota(); setLauncherStatus(result?.message || (result?.success ? 'Запуск отправлен в Steam.' : 'Не удалось запустить игру.'), result?.success === true); }
    catch (error) { console.error('Ошибка запуска Dota 2:', error); setLauncherStatus(`Ошибка запуска: ${errorMessage(error)}`); }
    finally { launchDotaButton.disabled = false; launchDotaButton.textContent = 'Запустить игру'; }
});
const checkVersionButton = $('checkVersion');
if (checkVersionButton) checkVersionButton.addEventListener('click', async () => {
    const result = await checkDotaVersion();
    if (!result?.success) setLauncherStatus(result?.message || 'Не удалось проверить версию игры.');
    else setLauncherStatus('Версия Dota 2 успешно проверена.', true);
});

// PLAYER STATISTICS
let statisticsRequestRunning = false;
function setStatisticsStatus(message, isError = false) {
    const el = $('statisticsStatus');
    if (!el) return;
    el.textContent = message;
    el.classList.toggle('error', Boolean(isError));
}
function makeStatisticsRow(title, detail, resultClass = '') {
    const row = document.createElement('div');
    row.className = 'statistics-row';
    const heading = document.createElement('strong');
    heading.textContent = title;
    const description = document.createElement('small');
    description.textContent = detail;
    if (resultClass) description.classList.add(resultClass);
    row.append(heading, description);
    return row;
}
function renderStatistics(data) {
    if (!data?.connected) {
        setStatisticsStatus('Профиль не подключён. Введи SteamID64 или ссылку на числовой Steam-профиль.');
        $('statisticsProfile').hidden = true;
        setDisabled('refreshStatistics', true);
        setDisabled('disconnectSteamProfile', true);
        for (const id of ['statMatches','statWins','statLosses','statWinrate']) setText(id, '—');
        $('statisticsHeroes').replaceChildren(makeStatisticsRow('Нет данных', 'Сначала подключи Steam-профиль.'));
        $('statisticsMatches').replaceChildren(makeStatisticsRow('Нет данных', 'Сначала подключи Steam-профиль.'));
        return;
    }
    const profile = data.profile || {};
    $('statisticsProfile').hidden = false;
    setText('statisticsPlayerName', profile.personaname || 'Steam-пользователь');
    setText('statisticsSteamId', `SteamID64: ${profile.steamid64 || 'неизвестен'}`);
    setDisabled('refreshStatistics', false);
    setDisabled('disconnectSteamProfile', false);
    const totals = data.totals || {};
    setText('statMatches', Number(totals.matches || 0).toLocaleString('ru-RU'));
    setText('statWins', Number(totals.wins || 0).toLocaleString('ru-RU'));
    setText('statLosses', Number(totals.losses || 0).toLocaleString('ru-RU'));
    setText('statWinrate', `${Number(totals.winrate || 0).toLocaleString('ru-RU')}%`);
    const heroes = $('statisticsHeroes');
    heroes.replaceChildren();
    if (!Array.isArray(data.topHeroes) || !data.topHeroes.length) heroes.append(makeStatisticsRow('Нет данных', 'OpenDota пока не получила историю матчей.'));
    else data.topHeroes.forEach((hero, index) => heroes.append(makeStatisticsRow(
        `#${index + 1}  ${hero.name}`,
        `${hero.games} матчей · ${hero.wins} побед · винрейт ${hero.winrate}%`
    )));
    const matches = $('statisticsMatches');
    matches.replaceChildren();
    if (!Array.isArray(data.recentMatches) || !data.recentMatches.length) matches.append(makeStatisticsRow('Нет данных', 'Последние матчи не найдены.'));
    else data.recentMatches.forEach(match => {
        const date = match.startTime ? new Date(match.startTime * 1000).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'Дата неизвестна';
        const minutes = Math.floor((match.duration || 0) / 60);
        const seconds = String((match.duration || 0) % 60).padStart(2, '0');
        const result = match.won === null ? 'Результат неизвестен' : match.won ? 'Победа' : 'Поражение';
        const detail = `${date} · ${minutes}:${seconds} · ${match.kills}/${match.deaths}/${match.assists} · GPM ${match.gpm} · XPM ${match.xpm}`;
        matches.append(makeStatisticsRow(`${match.hero} — ${result}`, detail, match.won === null ? '' : match.won ? 'win' : 'loss'));
    });
    setStatisticsStatus(`Статистика загружена · ${Number(data.recentMatches?.length || 0)} последних матчей отображено.`);
}
async function loadStatistics() {
    if (statisticsRequestRunning) return;
    statisticsRequestRunning = true;
    setStatisticsStatus('Загружаем статистику из OpenDota...');
    try {
        const saved = await window.tempest.getStatisticsProfile();
        if (saved?.connected) {
            renderStatistics({ connected: true, profile: { ...saved.profile, steamid64: saved.steamid64 }, totals: { wins: 0, losses: 0, matches: 0, winrate: 0 }, topHeroes: [], recentMatches: [] });
            setStatisticsStatus('Профиль подключён. Получаем статистику...');
        } else {
            renderStatistics({ connected: false });
        }
        const data = await window.tempest.getStatistics();
        if (!data?.success) throw new Error(data?.message || 'Не удалось получить статистику.');
        renderStatistics(data);
    } catch (error) {
        console.error('Ошибка загрузки статистики:', error);
        setStatisticsStatus(errorMessage(error, 'Не удалось загрузить статистику.'), true);
    } finally { statisticsRequestRunning = false; }
}
async function connectSteamProfile() {
    const input = $('steamProfileInput');
    const value = input?.value.trim();
    if (!value) { setStatisticsStatus('Введи SteamID64 или ссылку на числовой Steam-профиль.', true); return; }
    const button = $('connectSteamProfile');
    if (button) { button.disabled = true; button.textContent = 'Проверяем...'; }
    setStatisticsStatus('Проверяем Steam-профиль через OpenDota...');
    try {
        const result = await window.tempest.connectSteamProfile(value);
        if (!result?.success) throw new Error(result?.message || 'Не удалось подключить профиль.');
        if (input) input.value = '';
        setStatisticsStatus(`Профиль ${result.profile?.personaname || ''} подключён. Загружаем статистику...`);
        await loadStatistics();
    } catch (error) {
        console.error('Ошибка подключения Steam-профиля:', error);
        setStatisticsStatus(errorMessage(error, 'Не удалось подключить Steam-профиль.'), true);
    } finally { if (button) { button.disabled = false; button.textContent = 'Подключить'; } }
}
async function disconnectSteamProfile() {
    const button = $('disconnectSteamProfile');
    if (button) button.disabled = true;
    try {
        await window.tempest.disconnectSteamProfile();
        renderStatistics({ connected: false });
        setStatisticsStatus('Steam-профиль отключён.');
    } catch (error) { setStatisticsStatus(errorMessage(error, 'Не удалось отключить профиль.'), true); }
    finally { if (button) button.disabled = false; }
}
$('connectSteamProfile')?.addEventListener('click', connectSteamProfile);
$('steamProfileInput')?.addEventListener('keydown', event => { if (event.key === 'Enter') connectSteamProfile(); });
$('refreshStatistics')?.addEventListener('click', loadStatistics);
$('disconnectSteamProfile')?.addEventListener('click', disconnectSteamProfile);

// INITIALIZATION
setDisabled('launchDota', true);
findDota();