'use strict';

// ==========================================
// TEMPESTCORE — RENDERER
// ==========================================

const $ = id => document.getElementById(id);
function setText(id, value) { const el = $(id); if (el) el.textContent = value; }
function setDisabled(id, disabled) { const el = $(id); if (el) el.disabled = Boolean(disabled); }
function setWidth(id, value) { const el = $(id); if (el) el.style.width = `${Math.max(0, Math.min(100, Number(value) || 0))}%`; }
function errorMessage(error, fallback = 'Произошла ошибка.') { return error && typeof error.message === 'string' && error.message ? error.message : fallback; }

// LAUNCHER SUBNAVIGATION
for (const tab of document.querySelectorAll('[data-launcher-tab]')) {
    tab.addEventListener('click', () => {
        if (tab.disabled) return;
        const name = tab.dataset.launcherTab;
        for (const item of document.querySelectorAll('[data-launcher-tab]')) {
            const active = item === tab;
            item.classList.toggle('active', active);
            item.setAttribute('aria-selected', String(active));
        }
        for (const panel of document.querySelectorAll('[data-launcher-page]')) {
            const active = panel.dataset.launcherPage === name;
            panel.classList.toggle('active', active);
            panel.hidden = !active;
        }
    });
}

// NAVIGATION
const navigationPages = [...document.querySelectorAll('.page')];
const pageStage = document.querySelector('.page-stage');
let pageTransitionRunning = false;

for (const link of document.querySelectorAll('nav a[data-page]')) {
    link.addEventListener('click', async event => {
        event.preventDefault();
        const pageName = link.dataset.page;
        const target = $(pageName);
        if (!target || pageTransitionRunning) return;

        const current = document.querySelector('.page.active-page');
        if (!current || current === target || !pageStage) return;

        const currentIndex = navigationPages.indexOf(current);
        const targetIndex = navigationPages.indexOf(target);
        const direction = targetIndex >= currentIndex ? 1 : -1;
        const duration = 420;
        const easing = 'cubic-bezier(.65, 0, .35, 1)';
        const reduceMotion = document.body.classList.contains('reduced-motion');

        pageTransitionRunning = true;
        document.querySelectorAll('nav a').forEach(item => item.classList.remove('active'));
        link.classList.add('active');

        try {
            if (reduceMotion) {
                current.classList.remove('active-page');
                target.classList.add('active-page');
            } else {
                // Put both pages into the same clipped stage. They remain fully opaque
                // and move together like adjacent panels in a horizontal carousel.
                target.classList.add('active-page');
                pageStage.classList.add('is-transitioning');
                pageStage.style.height = `${Math.max(current.scrollHeight, target.scrollHeight)}px`;

                const pageWidth = pageStage.clientWidth;
                const outgoing = current.animate(
                    [
                        { transform: 'translateX(0)' },
                        { transform: `translateX(${-direction * pageWidth}px)` }
                    ],
                    { duration, easing, fill: 'both' }
                );
                const incoming = target.animate(
                    [
                        { transform: `translateX(${direction * pageWidth}px)` },
                        { transform: 'translateX(0)' }
                    ],
                    { duration, easing, fill: 'both' }
                );

                await Promise.all([outgoing.finished, incoming.finished]);
                outgoing.cancel();
                incoming.cancel();
                current.classList.remove('active-page');
                pageStage.classList.remove('is-transitioning');
                pageStage.style.height = '';
            }
        } catch (error) {
            current.classList.remove('active-page');
            target.classList.add('active-page');
            pageStage.classList.remove('is-transitioning');
            pageStage.style.height = '';
            console.error('Ошибка перехода между страницами:', error);
        } finally {
            current.style.transform = '';
            target.style.transform = '';
            pageTransitionRunning = false;
        }

        if (pageName === 'optimizer') loadCatalog();
        if (pageName === 'statistics') loadStatistics();
        if (pageName === 'skins') loadSkinStudio();
        if (pageName === 'settings') loadSettings();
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
        setText('monitorStatus', `${info.gpuName || 'GPU не определён'} | Обновление каждые ${systemUpdateInterval / 1000} сек.`);
    } catch (error) { setText('monitorStatus', 'Ошибка получения системных данных'); console.error('Ошибка мониторинга:', error); }
    finally { systemUpdateRunning = false; }
}
let systemUpdateTimer = null;
let systemUpdateInterval = 2000;
let activeSystemUpdateInterval = 0;
function restartSystemUpdateTimer() {
    if (systemUpdateTimer) clearInterval(systemUpdateTimer);
    activeSystemUpdateInterval = systemUpdateInterval;
    systemUpdateTimer = setInterval(updateSystem, systemUpdateInterval);
}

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
    if (status === 'installed' || status === 'catalog_mismatch') {
        install.disabled = true;
        install.textContent = status === 'installed' ? 'Оптимизация установлена' : 'Установлена предыдущая версия';
        remove.disabled = false; remove.hidden = false; remove.textContent = 'Снять оптимизацию'; return;
    }
    if (status === 'legacy_installed' || status === 'modified_review' ||
        ['stale', 'stale_missing', 'legacy_missing', 'legacy_review', 'stale_review'].includes(status)) {
        install.disabled = true;
        install.textContent = status === 'modified_review' ? 'Файлы изменены' : 'Версия устарела';
        remove.disabled = false; remove.hidden = false; remove.textContent = 'Снять безопасно'; return;
    }
    if (['missing', 'partial', 'catalog_mismatch_partial'].includes(status)) {
        install.disabled = true; install.textContent = 'Требуется удаление';
        remove.disabled = false; remove.hidden = false; remove.textContent = 'Снять оптимизацию'; return;
    }
    if (status === 'not_installed') {
        install.disabled = false; install.textContent = 'Установить высокую оптимизацию';
        remove.disabled = true; remove.hidden = true; return;
    }
    install.disabled = true; install.textContent = 'Требуется проверка';
    remove.disabled = false; remove.hidden = false; remove.textContent = 'Снять безопасно';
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
    let finalMessage = '';
    let operationFailed = false;
    if (action === 'remove') {
        const currentStatus = card.querySelector('[data-role="package-status"]')?.dataset.status;
        const safeOnly = ['legacy_installed', 'legacy_missing', 'legacy_review', 'stale', 'stale_missing', 'stale_review', 'modified_review', 'missing', 'partial', 'catalog_mismatch_partial'].includes(currentStatus);
        const question = safeOnly
            ? `Снять оптимизацию «${pkg.name || pkg.id}» без применения старых резервных копий? Изменённые или неизвестные файлы останутся нетронутыми. После операции запусти проверку целостности Dota 2 в Steam.`
            : `Снять оптимизацию «${pkg.name || pkg.id}» и восстановить оригинальные VPK-файлы? Их имена останутся в папке Dota 2 — это штатные архивы игры.`;
        if (!window.confirm(question)) return;
    }
    activePackageOperations.add(pkg.id);
    const install = card.querySelector('[data-action="install"]'), remove = card.querySelector('[data-action="remove"]');
    const status = card.querySelector('[data-role="package-status"]');
    install.disabled = true; remove.disabled = true;
    install.textContent = action === 'install' ? 'Установка...' : 'Установить высокую оптимизацию';
    remove.textContent = action === 'remove' ? 'Снимаем...' : 'Снять оптимизацию';
    try {
        status.textContent = action === 'install'
            ? 'Подготовка и проверка файлов пакета...'
            : 'Проверка VPK и восстановление оригинальных игровых файлов...';
        const result = action === 'install'
            ? await window.tempest.downloadPackage(pkg.id)
            : await window.tempest.removePackage(pkg.id);
        if (!result || result.success !== true) throw new Error(result?.message || (action === 'install' ? 'Не удалось установить пакет.' : 'Не удалось снять оптимизацию.'));
        finalMessage = result.message || (action === 'install' ? 'Пакет успешно установлен.' : 'Оптимизация снята.');
        status.textContent = finalMessage;
    } catch (error) {
        operationFailed = true;
        finalMessage = errorMessage(error, action === 'install' ? 'Ошибка установки.' : 'Ошибка удаления.');
        status.textContent = finalMessage;
        console.error(`Ошибка операции ${action} для ${pkg.id}:`, error);
    } finally {
        activePackageOperations.delete(pkg.id);
        install.textContent = 'Установить высокую оптимизацию';
        remove.textContent = 'Снять оптимизацию';
        const refreshed = await refreshPackageStatus(pkg, card);
        if (finalMessage) {
            if (action === 'remove') {
                if (!operationFailed && refreshed?.status !== 'not_installed') {
                    status.textContent = `Операция завершилась, но проверка всё ещё обнаруживает установку: ${refreshed?.message || 'статус неизвестен'}`;
                    status.dataset.status = refreshed?.status || 'error';
                } else {
                    status.textContent = finalMessage;
                    // Keep the actual registry state so a failed removal can be retried safely.
                    if (operationFailed && refreshed?.status) status.dataset.status = refreshed.status;
                }
            } else {
                // Keep the download/install result visible; refreshPackageStatus otherwise overwrites API errors.
                status.textContent = finalMessage;
                if (operationFailed) status.dataset.status = 'error';
            }
        }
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
            setDisabled('launchDota', false); await checkDotaVersion();
        } else {
            setLauncherStatus(result?.message || 'Dota 2 не найдена. Проверь установку Steam.', false); setText('gamePath', 'Не определён');
            const pathEl = $('gamePath'); if (pathEl) pathEl.title = '';
            setText('buildId', 'Неизвестен'); setText('dashboardBuild', 'Не проверено'); setDisabled('launchDota', true);
        }
    } catch (error) { console.error('Ошибка поиска Dota 2:', error); setLauncherStatus(`Ошибка поиска: ${errorMessage(error)}`, false); setDisabled('launchDota', true); }
    finally { if (button) { button.disabled = false; button.textContent = 'Найти Dota 2'; } }
}
const findDotaButton = $('findDota'); if (findDotaButton) findDotaButton.addEventListener('click', findDota);
const launchDotaButton = $('launchDota');
if (launchDotaButton) launchDotaButton.addEventListener('click', async () => {
    launchDotaButton.disabled = true; launchDotaButton.textContent = 'Запуск...'; setLauncherStatus('Отправляем запрос на запуск через Steam...');
    try { const result = await window.tempest.launchDota({
        displayMode: appSettings.launcherDisplayMode,
        resolution: appSettings.launcherResolution,
        refreshRate: appSettings.launcherRefreshRate,
        renderer: appSettings.launcherRenderer,
        customArgs: appSettings.launcherCustomArgs,
        applyMode: appSettings.launcherApplyMode
    }); setLauncherStatus(result?.message || (result?.success ? 'Запуск отправлен в Steam.' : 'Не удалось запустить игру.'), result?.success === true); }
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
let statisticsMatchesLoading = false;
let statisticsMatchOffset = 0;
let statisticsHasMoreMatches = false;
const STATISTICS_MATCH_PAGE_SIZE = 20;
const statisticsMatchDetailsCache = new Map();

function setStatisticsStatus(message, isError = false) {
    const el = $('statisticsStatus');
    if (!el) return;
    el.textContent = message;
    el.classList.toggle('error', Boolean(isError));
}
function setStatisticsHistoryStatus(message) {
    const el = $('statisticsHistoryStatus');
    if (el) el.textContent = message;
}
function createStatisticsHeroPortrait(source, alt, fallbackLabel, className) {
    const makeFallback = () => {
        const fallback = document.createElement('div');
        fallback.className = `${className} statistics-hero-mark-fallback`;
        fallback.textContent = typeof fallbackLabel === 'number'
            ? String(fallbackLabel).padStart(2, '0')
            : String(fallbackLabel || 'D').slice(0, 2).toUpperCase();
        return fallback;
    };
    // Portrait bytes are fetched in the main process; renderer accepts only PNG data URLs.
    if (typeof source !== 'string' || source.length > 700000 ||
        !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(source)) return makeFallback();
    const image = document.createElement('img');
    image.className = className;
    image.alt = alt || 'Портрет героя';
    image.loading = 'lazy';
    image.decoding = 'async';
    image.addEventListener('error', () => image.replaceWith(makeFallback()), { once: true });
    image.src = source;
    return image;
}

function renderStatisticsHero(containerId, hero, rank) {
    const container = $(containerId);
    if (!container) return;
    container.replaceChildren();
    if (!hero) {
        const empty = document.createElement('p');
        empty.className = 'statistics-empty';
        empty.textContent = 'Пока нет данных по герою.';
        container.appendChild(empty);
        return;
    }
    const mark = createStatisticsHeroPortrait(hero.heroPortrait, hero.name, rank, 'statistics-hero-mark');
    const copy = document.createElement('div');
    copy.className = 'statistics-hero-copy';
    const name = document.createElement('h3');
    name.textContent = hero.name || 'Неизвестный герой';
    const description = document.createElement('p');
    description.textContent = `${Number(hero.games || 0).toLocaleString('ru-RU')} матчей · ${Number(hero.wins || 0).toLocaleString('ru-RU')} побед`;
    const stats = document.createElement('div');
    stats.className = 'statistics-hero-stats';
    for (const [label, value] of [
        ['Матчи', Number(hero.games || 0).toLocaleString('ru-RU')],
        ['Победы', Number(hero.wins || 0).toLocaleString('ru-RU')],
        ['Винрейт', `${Number(hero.winrate || 0).toLocaleString('ru-RU')}%`]
    ]) {
        const item = document.createElement('div');
        item.className = 'statistics-hero-stat';
        const itemLabel = document.createElement('span');
        itemLabel.textContent = label;
        const itemValue = document.createElement('strong');
        itemValue.textContent = value;
        item.append(itemLabel, itemValue);
        stats.appendChild(item);
    }
    copy.append(name, description, stats);
    container.append(mark, copy);
}
function formatStatisticsDuration(value) {
    const total = Math.max(0, Number(value) || 0);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
function formatStatisticsDate(value) {
    const timestamp = Number(value) || 0;
    return timestamp > 0
        ? new Date(timestamp * 1000).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' })
        : '—';
}
function createStatisticsMatchCell(value, className = '') {
    const cell = document.createElement('span');
    cell.className = `statistics-match-cell ${className}`.trim();
    const strong = document.createElement('strong');
    strong.textContent = String(value ?? '—');
    cell.appendChild(strong);
    return cell;
}
function createStatisticsMatchRow(match) {
    const row = document.createElement('article');
    row.className = 'statistics-match';
    row.dataset.matchId = String(match.matchId || '');
    row.dataset.result = match.won === null ? 'unknown' : match.won ? 'win' : 'loss';
    const summary = document.createElement('button');
    summary.type = 'button';
    summary.className = 'statistics-match-summary';
    summary.dataset.matchToggle = 'true';
    summary.setAttribute('aria-expanded', 'false');
    const heroCell = document.createElement('span');
    heroCell.className = 'statistics-match-cell statistics-match-hero-cell';
    heroCell.append(
        createStatisticsHeroPortrait(match.heroPortrait, match.hero, match.hero, 'statistics-match-hero-portrait'),
        Object.assign(document.createElement('strong'), {
            className: 'statistics-match-hero-name',
            textContent: match.hero || 'Неизвестный герой'
        })
    );
    summary.append(
        heroCell,
        createStatisticsMatchCell(match.won === null ? 'Нет данных' : match.won ? 'Победа' : 'Поражение',
            `statistics-match-result ${match.won === null ? 'unknown' : match.won ? 'win' : 'loss'}`),
        createStatisticsMatchCell(`${match.kills}/${match.deaths}/${match.assists}`),
        createStatisticsMatchCell(formatStatisticsDuration(match.duration)),
        createStatisticsMatchCell(match.gpm),
        createStatisticsMatchCell(match.xpm),
        createStatisticsMatchCell(formatStatisticsDate(match.startTime))
    );
    const details = document.createElement('div');
    details.className = 'statistics-match-details';
    details.hidden = true;
    row.append(summary, details);
    return row;
}
function appendStatisticsMatches(matches) {
    const container = $('statisticsMatches');
    if (!container || !Array.isArray(matches)) return;
    for (const match of matches) container.appendChild(createStatisticsMatchRow(match));
}
function setStatisticsLoadMoreState() {
    const button = $('loadMoreStatisticsMatches');
    if (!button) return;
    button.disabled = statisticsMatchesLoading || !statisticsHasMoreMatches;
    button.textContent = statisticsMatchesLoading ? 'Загрузка...' : statisticsHasMoreMatches ? 'Показать ещё матчи' : 'Больше матчей нет';
}

let statisticsDataPromise = null;

function requestStatisticsData() {
    if (!statisticsDataPromise) {
        statisticsDataPromise = Promise.resolve()
            .then(() => window.tempest.getStatistics())
            .finally(() => { statisticsDataPromise = null; });
    }
    return statisticsDataPromise;
}

function setDashboardMatchEmpty(title, description) {
    setText('dashboardMatchEmptyTitle', title);
    setText('dashboardMatchEmptyDescription', description);
}

function renderDashboardHero(rank, hero) {
    const portrait = $(`dashboardHero${rank}Portrait`);
    if (!portrait) return;
    const hasData = Boolean(hero && Number(hero.games) > 0);
    const image = createStatisticsHeroPortrait(
        hasData ? hero.heroPortrait : null,
        hasData ? hero.name : 'Портрет героя',
        rank,
        'dashboard-hero-portrait'
    );
    portrait.replaceChildren(image);
    setText(`dashboardHero${rank}Name`, hasData ? (hero.name || 'Неизвестный герой') : 'Нет данных');
    setText(
        `dashboardHero${rank}Meta`,
        hasData
            ? `${Number(hero.games || 0).toLocaleString('ru-RU')} матчей · ${Number(hero.winrate || 0).toLocaleString('ru-RU')}% побед`
            : 'Пока нет данных'
    );
}

function renderDashboardMatch(match, connected) {
    const empty = $('dashboardMatchEmpty');
    const container = $('dashboardLastMatch');
    if (!empty || !container) return;

    if (!match) {
        container.hidden = true;
        empty.hidden = false;
        setDashboardMatchEmpty(
            connected ? 'Нет данных о матчах' : 'Steam-профиль не подключён',
            connected
                ? 'История матчей скрыта или пока недоступна в OpenDota.'
                : 'Подключи Steam-профиль во вкладке Statistics, чтобы увидеть последнюю игру.'
        );
        return;
    }

    empty.hidden = true;
    container.hidden = false;
    container.replaceChildren();

    const portrait = createStatisticsHeroPortrait(match.heroPortrait, match.hero, match.hero, 'dashboard-match-portrait');
    const copy = document.createElement('div');
    copy.className = 'dashboard-match-copy';

    const titleRow = document.createElement('div');
    titleRow.className = 'dashboard-match-title-row';
    const title = document.createElement('strong');
    title.className = 'dashboard-match-title';
    title.textContent = match.hero || 'Неизвестный герой';

    const result = document.createElement('span');
    const resultLabel = match.won === null ? 'Нет данных' : match.won ? 'Победа' : 'Поражение';
    result.className = `dashboard-match-result ${match.won === null ? 'unknown' : match.won ? 'win' : 'loss'}`;
    result.textContent = resultLabel;
    titleRow.append(title, result);

    const stats = document.createElement('div');
    stats.className = 'dashboard-match-stats';
    const values = [
        ['K / D / A', `${Number(match.kills) || 0} / ${Number(match.deaths) || 0} / ${Number(match.assists) || 0}`],
        ['Время', formatStatisticsDuration(match.duration)],
        ['GPM', Number(match.gpm) || 0],
        ['XPM', Number(match.xpm) || 0],
        ['Дата', formatStatisticsDate(match.startTime)]
    ];
    for (const [label, value] of values) {
        const item = document.createElement('div');
        item.className = 'dashboard-match-stat';
        const itemLabel = document.createElement('span');
        itemLabel.textContent = label;
        const itemValue = document.createElement('strong');
        itemValue.textContent = String(value);
        item.append(itemLabel, itemValue);
        stats.appendChild(item);
    }

    copy.append(titleRow, stats);
    container.append(portrait, copy);
}

function renderDashboardStatistics(data) {
    const connected = data?.connected === true;
    const matches = Array.isArray(data?.recentMatches) ? data.recentMatches : [];
    const heroes = Array.isArray(data?.topHeroes)
        ? data.topHeroes.filter(hero => Number(hero.games) > 0)
        : [];

    renderDashboardMatch(matches[0] || null, connected);
    renderDashboardHero(1, heroes[0] || null);
    renderDashboardHero(2, heroes[1] || null);
    renderDashboardHero(3, heroes[2] || null);
}

async function loadDashboardStatistics() {
    try {
        const saved = await window.tempest.getStatisticsProfile();
        if (!saved?.connected) {
            renderDashboardStatistics({ connected: false });
            return;
        }
        const data = await requestStatisticsData();
        if (!data?.success) throw new Error(data?.message || 'Не удалось получить статистику.');
        renderDashboardStatistics(data);
    } catch (error) {
        console.error('Ошибка загрузки статистики главной страницы:', error);
        renderDashboardStatistics({ connected: true, recentMatches: [], topHeroes: [] });
        setDashboardMatchEmpty('Не удалось загрузить последнюю игру', errorMessage(error, 'Ошибка загрузки статистики.'));
    }
}

function renderStatistics(data) {
    renderDashboardStatistics(data);
    if (!data?.connected) {
        setStatisticsStatus('Профиль не подключён. Введи SteamID64 или ссылку на числовой Steam-профиль.');
        $('statisticsProfile').hidden = true;
        setDisabled('refreshStatistics', true);
        setDisabled('disconnectSteamProfile', true);
        for (const id of ['statMatches','statWins','statLosses','statWinrate']) setText(id, '—');
        renderStatisticsHero('statisticsHero1', null, 1);
        renderStatisticsHero('statisticsHero2', null, 2);
        renderStatisticsHero('statisticsHero3', null, 3);
        if ($('statisticsTopHeroes')) $('statisticsTopHeroes').hidden = false;
        if ($('statisticsPrivacyNotice')) $('statisticsPrivacyNotice').hidden = true;
        $('statisticsMatches').replaceChildren();
        statisticsMatchOffset = 0;
        statisticsHasMoreMatches = false;
        setStatisticsHistoryStatus('Подключи Steam-профиль, чтобы увидеть матчи.');
        setStatisticsLoadMoreState();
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
    const matches = Array.isArray(data.recentMatches) ? data.recentMatches : [];
    const hasMatchHistory = data.matchHistoryAvailable === true && matches.length > 0;
    const heroSection = $('statisticsTopHeroes');
    const privacyNotice = $('statisticsPrivacyNotice');
    if (heroSection) heroSection.hidden = !hasMatchHistory;
    if (privacyNotice) privacyNotice.hidden = hasMatchHistory;

    const heroes = Array.isArray(data.topHeroes)
        ? data.topHeroes.filter(hero => Number(hero.games) > 0)
        : [];
    if (hasMatchHistory) {
        renderStatisticsHero('statisticsHero1', heroes[0], 1);
        renderStatisticsHero('statisticsHero2', heroes[1], 2);
        renderStatisticsHero('statisticsHero3', heroes[2], 3);
    } else {
        for (const id of ['statMatches','statWins','statLosses','statWinrate']) setText(id, '—');
    }

    $('statisticsMatches').replaceChildren();
    appendStatisticsMatches(matches);
    statisticsMatchOffset = matches.length;
    statisticsHasMoreMatches = Boolean(data.hasMoreMatches);
    setStatisticsHistoryStatus(hasMatchHistory
        ? `Показано матчей: ${matches.length}. Дополнительные матчи загружаются по запросу.`
        : 'История скрыта или недоступна. Проверь настройки приватности Steam и доступность профиля в OpenDota.');
    setStatisticsLoadMoreState();
    setStatisticsStatus(hasMatchHistory
        ? `Статистика загружена · ${matches.length} матчей в истории.`
        : 'Профиль подключён, но история матчей недоступна.');
}
async function loadStatistics() {
    if (statisticsRequestRunning) return;
    statisticsRequestRunning = true;
    setStatisticsStatus('Загружаем статистику из OpenDota...');
    try {
        const saved = await window.tempest.getStatisticsProfile();
        if (saved?.connected) {
            renderStatistics({ connected: true, profile: { ...saved.profile, steamid64: saved.steamid64 }, totals: { wins: 0, losses: 0, matches: 0, winrate: 0 }, topHeroes: [], recentMatches: [], hasMoreMatches: false });
            setStatisticsStatus('Профиль подключён. Получаем статистику...');
        } else {
            renderStatistics({ connected: false });
        }
        const data = await requestStatisticsData();
        if (!data?.success) throw new Error(data?.message || 'Не удалось получить статистику.');
        renderStatistics(data);
    } catch (error) {
        console.error('Ошибка загрузки статистики:', error);
        setStatisticsStatus(errorMessage(error, 'Не удалось загрузить статистику.'), true);
    } finally { statisticsRequestRunning = false; }
}
async function loadMoreStatisticsMatches() {
    if (statisticsMatchesLoading || !statisticsHasMoreMatches) return;
    statisticsMatchesLoading = true;
    setStatisticsLoadMoreState();
    setStatisticsHistoryStatus('Загружаем следующую порцию матчей...');
    try {
        const result = await window.tempest.getStatisticsMatches(statisticsMatchOffset);
        if (!result?.success || !Array.isArray(result.matches)) throw new Error(result?.message || 'Не удалось загрузить матчи.');
        appendStatisticsMatches(result.matches);
        statisticsMatchOffset += result.matches.length;
        statisticsHasMoreMatches = Boolean(result.hasMoreMatches);
        setStatisticsHistoryStatus(result.matches.length ? `Показано матчей: ${statisticsMatchOffset}.` : 'Больше доступных матчей не найдено.');
    } catch (error) {
        console.error('Ошибка загрузки истории матчей:', error);
        setStatisticsHistoryStatus(errorMessage(error, 'Не удалось загрузить следующие матчи.'));
    } finally {
        statisticsMatchesLoading = false;
        setStatisticsLoadMoreState();
    }
}
function createStatisticsDetailSection(title, entries, emptyMessage) {
    const section = document.createElement('section');
    section.className = 'statistics-match-detail-section';
    const heading = document.createElement('h3');
    heading.textContent = title;
    const list = document.createElement('div');
    list.className = 'statistics-match-detail-items';
    if (!Array.isArray(entries) || !entries.length) {
        const empty = document.createElement('p');
        empty.className = 'statistics-match-detail-empty';
        empty.textContent = emptyMessage;
        list.appendChild(empty);
    } else {
        for (const entry of entries) {
            const chip = document.createElement('span');
            chip.className = 'statistics-match-detail-chip';
            chip.textContent = entry;
            list.appendChild(chip);
        }
    }
    section.append(heading, list);
    return section;
}
function createStatisticsItemSection(title, entries, emptyMessage) {
    const section = document.createElement('section');
    section.className = 'statistics-match-detail-section statistics-match-detail-item-section';
    const heading = document.createElement('h3');
    heading.textContent = title;
    const list = document.createElement('div');
    list.className = 'statistics-match-detail-items';
    if (!Array.isArray(entries) || !entries.length) {
        const empty = document.createElement('p');
        empty.className = 'statistics-match-detail-empty';
        empty.textContent = emptyMessage;
        list.appendChild(empty);
    } else {
        for (const entry of entries) {
            const card = document.createElement('div');
            card.className = 'statistics-item-card';
            card.title = entry.name || 'Предмет Dota 2';
            if (typeof entry.iconData === 'string' && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(entry.iconData)) {
                const image = document.createElement('img');
                image.className = 'statistics-item-icon';
                image.src = entry.iconData;
                image.alt = entry.name || 'Предмет Dota 2';
                image.loading = 'lazy';
                image.addEventListener('error', () => {
                    image.remove();
                    card.classList.add('statistics-item-card-no-icon');
                }, { once: true });
                card.appendChild(image);
            } else {
                card.classList.add('statistics-item-card-no-icon');
            }
            const name = document.createElement('span');
            name.className = 'statistics-item-name';
            name.textContent = entry.name || 'Неизвестный предмет';
            card.appendChild(name);
            list.appendChild(card);
        }
    }
    section.append(heading, list);
    return section;
}
function renderStatisticsMatchDetails(container, data) {
    container.replaceChildren();
    const meta = document.createElement('p');
    meta.className = 'statistics-match-detail-meta';
    meta.textContent = `Матч #${data.matchId} · Герой: ${data.hero || 'неизвестен'} · Длительность: ${formatStatisticsDuration(data.duration)}`;
    const grid = document.createElement('div');
    grid.className = 'statistics-match-detail-grid';
    const finalItems = data.finalItems || [];
    const purchases = (data.purchases || []).map(item =>
        `${formatStatisticsDuration(item.time)} — ${item.name}${item.charges > 1 ? ` ×${item.charges}` : ''}`);
    const abilities = (data.abilities || []).map(item => `Уровень ${item.level}: ${item.name}`);
    grid.append(
        createStatisticsItemSection('Итоговые предметы', finalItems, 'Нет данных об итоговом инвентаре.'),
        createStatisticsDetailSection('Покупки по времени', purchases, 'Журнал покупок для этого матча недоступен.'),
        createStatisticsDetailSection('Прокачка способностей', abilities, 'Данные о прокачке для этого матча недоступны.')
    );
    container.append(meta, grid);
}
async function toggleStatisticsMatch(row, button) {
    const details = row.querySelector('.statistics-match-details');
    const matchId = row.dataset.matchId;
    if (!details || !matchId) return;
    if (!details.hidden) {
        details.hidden = true;
        button.setAttribute('aria-expanded', 'false');
        return;
    }
    details.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    const cached = statisticsMatchDetailsCache.get(matchId);
    if (cached) {
        renderStatisticsMatchDetails(details, cached);
        return;
    }
    const loading = document.createElement('p');
    loading.className = 'statistics-match-detail-meta';
    loading.textContent = 'Загружаем детали матча из OpenDota...';
    details.replaceChildren(loading);
    try {
        const result = await window.tempest.getStatisticsMatchDetails(matchId);
        if (!result?.success) throw new Error(result?.message || 'Подробности матча недоступны.');
        statisticsMatchDetailsCache.set(matchId, result);
        renderStatisticsMatchDetails(details, result);
    } catch (error) {
        console.error('Ошибка загрузки деталей матча:', error);
        const message = document.createElement('p');
        message.className = 'statistics-match-detail-empty';
        message.textContent = errorMessage(error, 'Не удалось загрузить подробности матча.');
        details.replaceChildren(message);
    }
}
async function connectSteamProfile() {
    const input = $('steamProfileInput');
    const value = input?.value.trim();
    if (!value) { setStatisticsStatus('Введи SteamID64 или ссылку на числовой Steam-профиль.', true); return; }
    const button = $('connectSteamProfile');
    let retryableOpenDotaFailure = false;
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
        const errorText = String(error?.message || error);
        retryableOpenDotaFailure = /OpenDota временно недоступна \(HTTP 522\)/i.test(errorText);
        if (retryableOpenDotaFailure) {
            setStatisticsStatus('OpenDota временно не отвечает (HTTP 522). Подожди немного и нажми «Повторить». Steam ID менять не нужно.', true);
        } else {
            setStatisticsStatus(errorMessage(error, 'Не удалось подключить Steam-профиль.'), true);
        }
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = retryableOpenDotaFailure ? 'Повторить' : 'Подключить';
        }
    }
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
$('loadMoreStatisticsMatches')?.addEventListener('click', loadMoreStatisticsMatches);
$('statisticsMatches')?.addEventListener('click', event => {
    const button = event.target instanceof Element ? event.target.closest('[data-match-toggle]') : null;
    const row = button?.closest('.statistics-match');
    if (button && row) toggleStatisticsMatch(row, button);
});


/* SKIN STUDIO — D2PFX */
let skinCatalogData = null;
let skinInstalledData = [];
let skinCatalogLoading = false;
let skinPage = 1;
const SKIN_PAGE_SIZE = 24;

function setSkinStatus(message, isError = false) {
    const element = $('skinStatus');
    if (!element) return;
    element.textContent = message;
    element.classList.toggle('error', Boolean(isError));
}
function skinElement(tag, className, value) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (value !== undefined && value !== null) element.textContent = String(value);
    return element;
}
const SKIN_FAVORITES_KEY = 'tempestcore.skinStudio.favorites.v1';
function readSkinFavorites() {
    try {
        const saved = JSON.parse(window.localStorage.getItem(SKIN_FAVORITES_KEY) || '[]');
        return Array.isArray(saved)
            ? [...new Set(saved.filter(id => typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id)))].slice(0, 10000)
            : [];
    } catch (error) {
        console.warn('Не удалось прочитать избранное Skin Studio:', error);
        return [];
    }
}
let skinFavoriteIds = readSkinFavorites();
function toggleSkinFavorite(modId) {
    const wasFavorite = skinFavoriteIds.includes(modId);
    const next = wasFavorite
        ? skinFavoriteIds.filter(id => id !== modId)
        : [...skinFavoriteIds, modId];
    try {
        window.localStorage.setItem(SKIN_FAVORITES_KEY, JSON.stringify(next));
        skinFavoriteIds = next;
        renderSkinCategories();
        renderSkinGrid();
        setSkinStatus(wasFavorite ? 'Мод удалён из избранного.' : 'Мод добавлен в избранное.');
    } catch (error) {
        console.error('Не удалось сохранить избранное Skin Studio:', error);
        setSkinStatus('Не удалось сохранить избранное. Проверь доступ к локальному хранилищу приложения.', true);
    }
}
function renderSkinCategories() {
    const select = $('skinCategory');
    if (!select || !skinCatalogData) return;
    const selected = select.value || 'all';
    select.replaceChildren();
    select.appendChild(new Option('Все категории', 'all'));
    select.appendChild(new Option('Избранное (' + skinFavoriteIds.length + ')', 'favorites'));
    for (const category of skinCatalogData.categories || []) {
        select.appendChild(new Option(category.name + ' (' + category.count + ')', category.id));
    }
    select.value = [...select.options].some(option => option.value === selected) ? selected : 'all';
}
function getFilteredSkinMods() {
    if (!skinCatalogData || !Array.isArray(skinCatalogData.mods)) return [];
    const query = String($('skinSearch')?.value || '').trim().toLocaleLowerCase('ru-RU');
    const category = $('skinCategory')?.value || 'all';
    const sort = $('skinSort')?.value || 'popular';
    const installedIds = new Set(skinInstalledData.map(item => item.id));
    const favoriteIds = new Set(skinFavoriteIds);
    const list = skinCatalogData.mods.filter(mod => {
        if (category === 'favorites' && !favoriteIds.has(mod.id)) return false;
        if (category !== 'all' && category !== 'favorites' && mod.category !== category) return false;
        if (!query) return true;
        return [mod.name, mod.author, mod.categoryName, mod.groupName].some(value =>
            String(value || '').toLocaleLowerCase('ru-RU').includes(query)
        );
    });
    list.sort((a, b) => {
        if (sort === 'newest' && Number(a.date) !== Number(b.date)) return Number(b.date || 0) - Number(a.date || 0);
        const installedDifference = Number(installedIds.has(a.id)) - Number(installedIds.has(b.id));
        if (installedDifference) return installedDifference;
        return a.name.localeCompare(b.name, 'ru');
    });
    return list;
}
function renderSkinInstalled() {
    const container = $('skinInstalledList');
    if (!container) return;
    container.replaceChildren();
    if (!skinInstalledData.length) {
        container.appendChild(skinElement('p', 'skin-empty-text', 'Пока нет установленных модификаций Skin Studio.'));
        return;
    }
    for (const mod of skinInstalledData) {
        const row = skinElement('article', 'skin-installed-row');
        const info = skinElement('div', 'skin-installed-info');
        info.append(
            skinElement('strong', '', mod.name),
            skinElement('span', '', [mod.categoryName, mod.author ? 'Автор: ' + mod.author : '', 'Слот pak' + mod.slot].filter(Boolean).join(' · '))
        );
        const remove = skinElement('button', 'secondary-button skin-remove-button', 'Удалить');
        remove.type = 'button';
        remove.dataset.skinRemove = mod.id;
        row.append(info, remove);
        container.appendChild(row);
    }
}
function setSkinPreview(image, preview, fallback) {
    const media = image.parentElement;
    media?.querySelector('.skin-preview-fallback')?.remove();
    image.hidden = false;
    image.onerror = () => {
        if (fallback && image.dataset.fallbackUsed !== '1') {
            image.dataset.fallbackUsed = '1';
            image.src = fallback;
            return;
        }
        image.hidden = true;
        if (media && !media.querySelector('.skin-preview-fallback')) {
            media.insertBefore(skinElement('div', 'skin-preview-fallback', 'D2'), image);
        }
    };
    image.dataset.fallbackUsed = '0';
    if (preview) image.src = preview;
    else if (fallback) {
        image.dataset.fallbackUsed = '1';
        image.src = fallback;
    } else {
        image.hidden = true;
        if (media && !media.querySelector('.skin-preview-fallback')) {
            media.insertBefore(skinElement('div', 'skin-preview-fallback', 'D2'), image);
        }
    }
}
function createSkinCard(mod) {
    const installed = skinInstalledData.find(item => item.id === mod.id);
    const card = skinElement('article', 'skin-card');
    card.dataset.modId = mod.id;

    const variants = Array.isArray(mod.variants) ? mod.variants : [];
    const initialVariant = variants[0] || {};
    const preview = initialVariant.preview || mod.preview;
    const previewFallback = initialVariant.previewFallback || mod.previewFallback;

    const media = skinElement('div', 'skin-card-media');
    if (preview || previewFallback) {
        const image = document.createElement('img');
        image.alt = mod.name;
        image.loading = 'lazy';
        image.decoding = 'async';
        image.referrerPolicy = 'no-referrer';
        media.appendChild(image);
        setSkinPreview(image, preview, previewFallback);
    } else {
        media.appendChild(skinElement('div', 'skin-preview-fallback', 'D2'));
    }
    media.appendChild(skinElement('span', 'skin-card-category', mod.categoryName || 'Модификация'));
    card.appendChild(media);

    const body = skinElement('div', 'skin-card-body');
    const title = skinElement('h3', 'skin-card-title', mod.name);
    body.appendChild(title);
    const details = [mod.author ? 'Автор: ' + mod.author : 'Автор не указан', mod.groupName || ''].filter(Boolean).join(' · ');
    body.appendChild(skinElement('p', 'skin-card-meta', details));

    let styleSelect = null;
    if (variants.length > 1) {
        styleSelect = document.createElement('select');
        styleSelect.className = 'skin-style-select';
        styleSelect.setAttribute('aria-label', 'Вариант модификации');
        styleSelect.dataset.skinStyle = 'true';
        variants.forEach((variant, index) => {
            styleSelect.appendChild(new Option(variant.label || ('Вариант ' + (index + 1)), String(index)));
        });
        styleSelect.addEventListener('change', () => {
            const selected = variants[Number(styleSelect.value)] || {};
            const currentImage = media.querySelector('img');
            if (!currentImage) return;
            setSkinPreview(currentImage, selected.preview || mod.preview, selected.previewFallback || mod.previewFallback);
        });
        body.appendChild(styleSelect);
    } else if (variants[0]?.label) {
        body.appendChild(skinElement('p', 'skin-card-style', variants[0].label));
    }

    const actions = skinElement('div', 'skin-card-actions');
    const isFavorite = skinFavoriteIds.includes(mod.id);
    const favorite = skinElement('button', 'secondary-button skin-favorite-button', isFavorite ? '★' : '☆');
    favorite.type = 'button';
    favorite.dataset.skinFavorite = mod.id;
    favorite.title = isFavorite ? 'Убрать из избранного' : 'Добавить в избранное';
    favorite.setAttribute('aria-label', favorite.title);
    favorite.setAttribute('aria-pressed', String(isFavorite));
    const install = skinElement('button', 'primary-button', installed ? 'Установлен · pak' + installed.slot : 'Установить');
    install.type = 'button';
    install.dataset.skinAction = 'install';
    install.disabled = Boolean(installed);
    actions.append(favorite, install);
    body.appendChild(actions);
    if (mod.tags?.effects || mod.tags?.icons) {
        const tags = skinElement('div', 'skin-card-tags');
        if (mod.tags.effects) tags.appendChild(skinElement('span', '', 'Эффекты'));
        if (mod.tags.icons) tags.appendChild(skinElement('span', '', 'Иконки'));
        body.appendChild(tags);
    }
    card.appendChild(body);
    return card;
}
function renderSkinGrid() {
    const grid = $('skinGrid');
    if (!grid) return;
    grid.replaceChildren();
    if (!skinCatalogData) {
        grid.appendChild(skinElement('div', 'skin-empty panel', 'Каталог пока недоступен.'));
        return;
    }
    const filtered = getFilteredSkinMods();
    const pageCount = Math.max(1, Math.ceil(filtered.length / SKIN_PAGE_SIZE));
    skinPage = Math.max(1, Math.min(skinPage, pageCount));
    const start = (skinPage - 1) * SKIN_PAGE_SIZE;
    const visible = filtered.slice(start, start + SKIN_PAGE_SIZE);
    setText('skinResultCount', 'Найдено модификаций: ' + filtered.length.toLocaleString('ru-RU'));
    setText('skinPageLabel', 'Страница ' + skinPage + ' из ' + pageCount);
    setDisabled('skinPrevPage', skinPage <= 1);
    setDisabled('skinNextPage', skinPage >= pageCount);
    if (!visible.length) {
        const empty = skinElement('div', 'skin-empty panel');
        empty.append(
            skinElement('strong', '', 'Ничего не найдено'),
            skinElement('p', '', 'Измени поисковый запрос или выбери другую категорию.')
        );
        grid.appendChild(empty);
        return;
    }
    const fragment = document.createDocumentFragment();
    for (const mod of visible) fragment.appendChild(createSkinCard(mod));
    grid.appendChild(fragment);
}
async function refreshSkinInstalled() {
    const result = await window.tempest.getInstalledSkinMods();
    if (result?.success && Array.isArray(result.mods)) {
        skinInstalledData = result.mods;
        renderSkinInstalled();
    } else {
        setSkinStatus(result?.message || 'Не удалось прочитать список установленных модов.', true);
    }
}
async function loadSkinStudio(force = false) {
    if (skinCatalogLoading) return;
    skinCatalogLoading = true;
    setSkinStatus(force ? 'Обновляем каталог D2PFX...' : 'Загружаем каталог D2PFX...');
    try {
        const result = await window.tempest.getSkinCatalog(force);
        if (!result?.success) throw new Error(result?.message || 'Не удалось загрузить каталог D2PFX.');
        skinCatalogData = result;
        renderSkinCategories();
        await refreshSkinInstalled();
        skinPage = 1;
        renderSkinGrid();
        setSkinStatus('Каталог загружен: ' + Number(result.count || 0).toLocaleString('ru-RU') + ' модификаций. Превью и архивы открываются из источников D2PFX.');
    } catch (error) {
        console.error('Ошибка Skin Studio:', error);
        setSkinStatus(errorMessage(error, 'Не удалось загрузить каталог D2PFX.'), true);
        if (!skinCatalogData) {
            const grid = $('skinGrid');
            if (grid) {
                grid.replaceChildren();
                const empty = skinElement('div', 'skin-empty panel');
                empty.append(
                    skinElement('strong', '', 'Каталог недоступен'),
                    skinElement('p', '', 'Проверь подключение к интернету и попробуй обновить каталог.')
                );
                grid.appendChild(empty);
            }
        }
    } finally {
        skinCatalogLoading = false;
    }
}
async function runSkinCardAction(button, action) {
    const card = button.closest('.skin-card');
    const modId = card?.dataset.modId;
    if (!modId) return;
    const styleSelect = card.querySelector('[data-skin-style]');
    const styleIndex = Number(styleSelect?.value || 0);
    const originalText = button.textContent;
    button.disabled = true;
    button.textContent = action === 'install' ? 'Установка...' : 'Скачивание...';
    setSkinStatus(action === 'install' ? 'Проверяем архив и устанавливаем мод...' : 'Скачиваем и проверяем архив...');
    try {
        const result = action === 'install'
            ? await window.tempest.installSkinMod(modId, styleIndex)
            : await window.tempest.downloadSkinMod(modId, styleIndex);
        setSkinStatus(result?.message || (result?.success ? 'Готово.' : 'Операция не выполнена.'), !result?.success);
        if (result?.success && action === 'install') {
            await refreshSkinInstalled();
            renderSkinGrid();
        }
    } catch (error) {
        setSkinStatus(errorMessage(error, 'Операция Skin Studio не удалась.'), true);
    } finally {
        if (button.isConnected) {
            button.disabled = action === 'install' && skinInstalledData.some(item => item.id === modId);
            button.textContent = button.disabled ? 'Установлен' : originalText;
        }
    }
}
$('refreshSkinCatalog')?.addEventListener('click', () => loadSkinStudio(true));
$('openSkinDownloads')?.addEventListener('click', async () => {
    try {
        const result = await window.tempest.openSkinDownloads();
        if (!result?.success) setSkinStatus(result?.message || 'Не удалось открыть папку загрузок.', true);
    } catch (error) { setSkinStatus(errorMessage(error, 'Не удалось открыть папку загрузок.'), true); }
});
$('skinSearch')?.addEventListener('input', () => { skinPage = 1; renderSkinGrid(); });
$('skinCategory')?.addEventListener('change', () => { skinPage = 1; renderSkinGrid(); });
$('skinSort')?.addEventListener('change', () => { skinPage = 1; renderSkinGrid(); });
$('skinPrevPage')?.addEventListener('click', () => { skinPage = Math.max(1, skinPage - 1); renderSkinGrid(); });
$('skinNextPage')?.addEventListener('click', () => { skinPage++; renderSkinGrid(); });
$('skinGrid')?.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const favoriteButton = target.closest('[data-skin-favorite]');
    if (favoriteButton) {
        toggleSkinFavorite(favoriteButton.dataset.skinFavorite);
        return;
    }
    const actionButton = target.closest('[data-skin-action]');
    if (actionButton) runSkinCardAction(actionButton, actionButton.dataset.skinAction);
});
$('skinInstalledList')?.addEventListener('click', async event => {
    const button = event.target instanceof Element ? event.target.closest('[data-skin-remove]') : null;
    if (!button) return;
    const modId = button.dataset.skinRemove;
    button.disabled = true;
    button.textContent = 'Удаление...';
    try {
        const result = await window.tempest.removeSkinMod(modId);
        setSkinStatus(result?.message || (result?.success ? 'Мод удалён.' : 'Не удалось удалить мод.'), !result?.success);
        if (result?.success) {
            await refreshSkinInstalled();
            renderSkinGrid();
        }
    } catch (error) {
        setSkinStatus(errorMessage(error, 'Не удалось удалить мод.'), true);
    } finally {
        if (button.isConnected) { button.disabled = false; button.textContent = 'Удалить'; }
    }
});

// SETTINGS
const SETTINGS_KEY = 'tempestcore.settings.v1';
const DEFAULT_SETTINGS = Object.freeze({ compact: false, reducedMotion: false, interactiveEffects: true, monitorEnabled: true, monitorInterval: 2000, style: 'normal', theme: 'system', launcherDisplayMode: 'default', launcherResolution: 'default', launcherRefreshRate: 'default', launcherRenderer: 'dx11', launcherCustomArgs: '', launcherApplyMode: 'temporary', launchProfiles: [], activeLaunchProfile: '' });
let appSettings = { ...DEFAULT_SETTINGS, launchProfiles: [] };
function readSettings() {
    try {
        const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
            appSettings = {
                compact: saved.compact === true,
                reducedMotion: saved.reducedMotion === true,
                interactiveEffects: saved.interactiveEffects !== false,
                monitorEnabled: saved.monitorEnabled !== false,
                monitorInterval: [2000, 5000, 10000].includes(Number(saved.monitorInterval)) ? Number(saved.monitorInterval) : DEFAULT_SETTINGS.monitorInterval,
                style: ['normal', 'matte', 'glass', 'carbon', 'neon', 'contrast'].includes(saved.style) ? saved.style : DEFAULT_SETTINGS.style,
                theme: ['system', 'dark', 'light', 'navy', 'blue', 'sky', 'darkred', 'red', 'pink'].includes(saved.theme) ? saved.theme : DEFAULT_SETTINGS.theme,
                launcherDisplayMode: ['default', 'windowed', 'borderless', 'fullscreen'].includes(saved.launcherDisplayMode) ? saved.launcherDisplayMode : DEFAULT_SETTINGS.launcherDisplayMode,
                launcherResolution: ['default', '1280x720', '1600x900', '1920x1080', '2560x1440', '3840x2160'].includes(saved.launcherResolution) ? saved.launcherResolution : DEFAULT_SETTINGS.launcherResolution,
                launcherRefreshRate: ['default', '60', '75', '90', '120', '144', '165', '240'].includes(String(saved.launcherRefreshRate)) ? String(saved.launcherRefreshRate) : DEFAULT_SETTINGS.launcherRefreshRate,
                launcherRenderer: ['dx11', 'vulkan'].includes(saved.launcherRenderer) ? saved.launcherRenderer : DEFAULT_SETTINGS.launcherRenderer,
                launcherCustomArgs: typeof saved.launcherCustomArgs === 'string' ? saved.launcherCustomArgs.slice(0, 500) : '',
                launcherApplyMode: ['temporary', 'steam'].includes(saved.launcherApplyMode) ? saved.launcherApplyMode : DEFAULT_SETTINGS.launcherApplyMode,
                launchProfiles: Array.isArray(saved.launchProfiles) ? saved.launchProfiles.slice(0, 20).filter(profile =>
                    profile && typeof profile === 'object' && typeof profile.id === 'string' &&
                    typeof profile.name === 'string' && profile.name.trim().length > 0
                ).map(profile => ({
                    id: profile.id.slice(0, 64),
                    name: profile.name.trim().slice(0, 32),
                    displayMode: ['default', 'windowed', 'borderless', 'fullscreen'].includes(profile.displayMode) ? profile.displayMode : 'default',
                    resolution: ['default', '1280x720', '1600x900', '1920x1080', '2560x1440', '3840x2160'].includes(profile.resolution) ? profile.resolution : 'default',
                    refreshRate: ['default', '60', '75', '90', '120', '144', '165', '240'].includes(String(profile.refreshRate)) ? String(profile.refreshRate) : 'default',
                    renderer: ['dx11', 'vulkan'].includes(profile.renderer) ? profile.renderer : 'dx11',
                    customArgs: typeof profile.customArgs === 'string' ? profile.customArgs.slice(0, 500) : ''
                })) : [],
                activeLaunchProfile: typeof saved.activeLaunchProfile === 'string' ? saved.activeLaunchProfile.slice(0, 64) : ''
            };
            if (appSettings.launchProfiles.length && !appSettings.launchProfiles.some(profile => profile.id === appSettings.activeLaunchProfile)) {
                appSettings.activeLaunchProfile = appSettings.launchProfiles[0].id;
            }
        }
    } catch (error) { console.warn('Не удалось прочитать настройки:', error); }
    applySettings();
}
function saveSettings() {
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(appSettings));
        setText('settingsSaveStatus', 'Настройки сохранены автоматически на этом компьютере.');
    } catch (error) {
        setText('settingsSaveStatus', 'Не удалось сохранить настройки в локальном хранилище.');
        console.error('Ошибка сохранения настроек:', error);
    }
}
function updateLauncherApplyModeInfo() {
    const selectedMode = appSettings.launcherApplyMode === 'steam' ? 'steam' : 'temporary';
    document.querySelectorAll('[data-launcher-apply-mode]').forEach(button => {
        const selected = button.dataset.launcherApplyMode === selectedMode;
        button.classList.toggle('is-selected', selected);
        button.setAttribute('aria-pressed', String(selected));
    });
    const info = $('launcherApplyModeInfo');
    if (!info) return;
    info.textContent = selectedMode === 'steam'
        ? 'Выбрано сохранение в Steam. Для записи параметров и запуска игры полностью закрой Steam через меню «Steam → Выход». При возврате к временному режиму TempestCore восстановит исходную строку параметров Steam.'
        : 'Выбрано временное применение. Параметры действуют только при запуске через TempestCore. Настройки Steam не меняются.';
}
function applySettings() {
    document.body.classList.toggle('compact-ui', appSettings.compact);
    document.body.classList.toggle('reduced-motion', appSettings.reducedMotion);
    const interactiveEffectsOff = !appSettings.interactiveEffects || appSettings.reducedMotion;
    document.body.classList.toggle('interactive-effects-off', interactiveEffectsOff);
    if (interactiveEffectsOff) {
        document.querySelectorAll('.tc-pointer-widget').forEach(widget => {
            widget.classList.remove('tc-pointer-widget');
            widget.style.removeProperty('--tc-pointer-x');
            widget.style.removeProperty('--tc-pointer-y');
        });
    }
    document.body.dataset.style = appSettings.style;
    document.body.dataset.theme = appSettings.theme;
    systemUpdateInterval = appSettings.monitorInterval;
    const monitorTab = document.querySelector('[data-launcher-tab="monitor"]');
    const monitorPage = document.querySelector('[data-launcher-page="monitor"]');
    if (monitorTab) {
        monitorTab.disabled = !appSettings.monitorEnabled;
        monitorTab.setAttribute('aria-disabled', String(!appSettings.monitorEnabled));
        monitorTab.title = appSettings.monitorEnabled ? '' : 'Мониторинг отключён в настройках производительности';
    }
    if (!appSettings.monitorEnabled && monitorPage?.classList.contains('active')) {
        const launchTab = document.querySelector('[data-launcher-tab="launch"]');
        launchTab?.click();
    }
    if (appSettings.monitorEnabled) {
        if (!systemUpdateTimer) {
            updateSystem();
            restartSystemUpdateTimer();
        } else if (systemUpdateTimer && systemUpdateInterval !== activeSystemUpdateInterval) {
            restartSystemUpdateTimer();
        }
    } else if (systemUpdateTimer) {
        clearInterval(systemUpdateTimer);
        systemUpdateTimer = null;
    }
    if ($('settingCompact')) $('settingCompact').checked = appSettings.compact;
    if ($('settingReducedMotion')) $('settingReducedMotion').checked = appSettings.reducedMotion;
    if ($('settingInteractiveEffects')) $('settingInteractiveEffects').checked = appSettings.interactiveEffects;
    if ($('settingMonitorEnabled')) $('settingMonitorEnabled').checked = appSettings.monitorEnabled;
    if ($('settingMonitorInterval')) $('settingMonitorInterval').value = String(appSettings.monitorInterval);
    if ($('settingStyle')) $('settingStyle').value = appSettings.style;
    if ($('settingTheme')) $('settingTheme').value = appSettings.theme;
    if ($('launcherDisplayMode')) $('launcherDisplayMode').value = appSettings.launcherDisplayMode;
    if ($('launcherResolution')) $('launcherResolution').value = appSettings.launcherResolution;
    if ($('launcherRefreshRate')) $('launcherRefreshRate').value = appSettings.launcherRefreshRate;
    if ($('launcherRenderer')) $('launcherRenderer').value = appSettings.launcherRenderer;
    if ($('launcherCustomArgs')) $('launcherCustomArgs').value = appSettings.launcherCustomArgs;
    if ($('launcherApplyMode')) $('launcherApplyMode').value = appSettings.launcherApplyMode;
    updateLauncherApplyModeInfo();
}
function loadSettings() {
    applySettings();
    setText('settingsSaveStatus', 'Изменения сохраняются автоматически на этом компьютере.');
}
function bindSetting(id, key, transform = value => value) {
    $(id)?.addEventListener('change', event => {
        appSettings[key] = transform(event.target);
        applySettings();
        saveSettings();
    });
}
bindSetting('settingCompact', 'compact', input => input.checked);
bindSetting('settingReducedMotion', 'reducedMotion', input => input.checked);
bindSetting('settingInteractiveEffects', 'interactiveEffects', input => input.checked);
bindSetting('settingMonitorEnabled', 'monitorEnabled', input => input.checked);
bindSetting('settingMonitorInterval', 'monitorInterval', input => Number(input.value));
bindSetting('settingStyle', 'style', input => input.value);
bindSetting('settingTheme', 'theme', input => input.value);
function bindLauncherSetting(id, key) {
    $(id)?.addEventListener('change', event => {
        appSettings[key] = event.target.value;
        if (key === 'launcherApplyMode') updateLauncherApplyModeInfo();
        saveSettings();
        setText('launcherSettingsStatus', 'Настройки сохранены. Они будут применены при следующем запуске Dota 2.');
    });
}
bindLauncherSetting('launcherDisplayMode', 'launcherDisplayMode');
bindLauncherSetting('launcherResolution', 'launcherResolution');
bindLauncherSetting('launcherRefreshRate', 'launcherRefreshRate');
bindLauncherSetting('launcherRenderer', 'launcherRenderer');
document.querySelectorAll('[data-launcher-apply-mode]').forEach(button => {
    button.addEventListener('click', () => {
        const mode = button.dataset.launcherApplyMode;
        if (!['temporary', 'steam'].includes(mode)) return;
        appSettings.launcherApplyMode = mode;
        updateLauncherApplyModeInfo();
        saveSettings();
        setText('launcherSettingsStatus', 'Способ применения сохранён.');
    });
});
$('launcherCustomArgs')?.addEventListener('change', event => {
    appSettings.launcherCustomArgs = event.target.value.slice(0, 500);
    saveSettings();
    setText('launcherSettingsStatus', 'Параметры сохранены. Они будут применены при следующем запуске Dota 2.');
});
function currentLaunchConfig() {
    return {
        displayMode: appSettings.launcherDisplayMode,
        resolution: appSettings.launcherResolution,
        refreshRate: appSettings.launcherRefreshRate,
        renderer: appSettings.launcherRenderer,
        customArgs: appSettings.launcherCustomArgs
    };
}
function applyLaunchConfig(profile) {
    appSettings.launcherDisplayMode = profile.displayMode;
    appSettings.launcherResolution = profile.resolution;
    appSettings.launcherRefreshRate = profile.refreshRate;
    appSettings.launcherRenderer = profile.renderer;
    appSettings.launcherCustomArgs = profile.customArgs;
    applySettings();
}
function renderLaunchProfiles() {
    const select = $('launchProfileSelect');
    if (!select) return;
    select.replaceChildren();
    if (!appSettings.launchProfiles.length) {
        const emptyOption = document.createElement('option');
        emptyOption.value = '';
        emptyOption.textContent = 'Нет сохранённых профилей';
        select.append(emptyOption);
    }
    appSettings.launchProfiles.forEach(profile => {
        const option = document.createElement('option');
        option.value = profile.id;
        option.textContent = profile.name;
        select.append(option);
    });
    select.value = appSettings.activeLaunchProfile;
    const active = appSettings.launchProfiles.find(profile => profile.id === appSettings.activeLaunchProfile);
    if ($('launchProfileName')) $('launchProfileName').value = active?.name || '';
    if ($('deleteLaunchProfile')) $('deleteLaunchProfile').disabled = !active;
    if ($('saveLaunchProfile')) $('saveLaunchProfile').disabled = !active;
}
function createLaunchProfile() {
    if (appSettings.launchProfiles.length >= 20) {
        setText('launchProfilesStatus', 'Можно создать не более 20 профилей.', true);
        return;
    }
    const activeProfile = appSettings.launchProfiles.find(profile => profile.id === appSettings.activeLaunchProfile);
    const enteredName = ($('launchProfileName')?.value || '').trim().slice(0, 32);
    const name = enteredName && enteredName !== activeProfile?.name
        ? enteredName
        : activeProfile ? (activeProfile.name + ' (копия)').slice(0, 32) : 'Новый профиль';
    const id = 'profile-' + Date.now().toString(36);
    const profile = { id, name, ...currentLaunchConfig() };
    appSettings.launchProfiles.push(profile);
    appSettings.activeLaunchProfile = id;
    saveSettings();
    renderLaunchProfiles();
    setText('launchProfilesStatus', 'Профиль создан. Нажми «Сохранить профиль», чтобы записать изменения после настройки.');
}
$('createLaunchProfile')?.addEventListener('click', createLaunchProfile);
$('saveLaunchProfile')?.addEventListener('click', () => {
    const profile = appSettings.launchProfiles.find(item => item.id === appSettings.activeLaunchProfile);
    if (!profile) { createLaunchProfile(); return; }
    profile.name = (($('launchProfileName')?.value || '').trim() || profile.name).slice(0, 32);
    Object.assign(profile, currentLaunchConfig());
    saveSettings();
    renderLaunchProfiles();
    setText('launchProfilesStatus', 'Профиль «' + profile.name + '» сохранён.');
});
$('launchProfileSelect')?.addEventListener('change', event => {
    const profile = appSettings.launchProfiles.find(item => item.id === event.target.value);
    if (!profile) return;
    appSettings.activeLaunchProfile = profile.id;
    applyLaunchConfig(profile);
    saveSettings();
    renderLaunchProfiles();
    setText('launchProfilesStatus', 'Применён профиль «' + profile.name + '».');
});
$('deleteLaunchProfile')?.addEventListener('click', () => {
    const index = appSettings.launchProfiles.findIndex(item => item.id === appSettings.activeLaunchProfile);
    if (index < 0) return;
    const removed = appSettings.launchProfiles.splice(index, 1)[0];
    const next = appSettings.launchProfiles[0];
    appSettings.activeLaunchProfile = next?.id || '';
    if (next) applyLaunchConfig(next);
    saveSettings();
    renderLaunchProfiles();
    setText('launchProfilesStatus', next ? 'Профиль «' + removed.name + '» удалён. Применён «' + next.name + '».' : 'Профиль удалён. Текущие параметры оставлены без изменений.');
});
$('resetLaunchProfile')?.addEventListener('click', () => {
    const defaults = { displayMode: 'default', resolution: 'default', refreshRate: 'default', renderer: 'dx11', customArgs: '' };
    Object.assign(appSettings, {
        launcherDisplayMode: defaults.displayMode, launcherResolution: defaults.resolution,
        launcherRefreshRate: defaults.refreshRate, launcherRenderer: defaults.renderer,
        launcherCustomArgs: defaults.customArgs
    });
    applySettings();
    const profile = appSettings.launchProfiles.find(item => item.id === appSettings.activeLaunchProfile);
    if (profile) Object.assign(profile, defaults);
    saveSettings();
    renderLaunchProfiles();
    setText('launchProfilesStatus', 'Параметры выбранного профиля сброшены к стандартным.');
});
renderLaunchProfiles();
$('resetSettings')?.addEventListener('click', () => {
    appSettings = { ...DEFAULT_SETTINGS, launchProfiles: [] };
    applySettings();
    renderLaunchProfiles();
    saveSettings();
    setText('settingsSaveStatus', 'Настройки сброшены к исходным значениям.');
});
readSettings();
renderLaunchProfiles();

// Lightweight pointer lighting for actual widget surfaces (never parent bars around buttons).
const INTERACTIVE_WIDGET_SELECTOR = [
    '.panel', '.welcome', '.bottom-card', '.game-status',
    '.hero-placeholder', '.optimization-features span', '.package-card',
    '.statistics-metric', '.statistics-hero-stat', '.statistics-match',
    '.statistics-match-detail-section', '.skin-card', '.skin-installed-row',
    '.settings-about-grid > div'
].join(',');
let pointerFrame = 0;
let pendingPointer = null;

function animatePointerGlow() {
    pointerFrame = 0;
    if (!pendingPointer || document.body.classList.contains('interactive-effects-off')) return;

    const { element, x, y } = pendingPointer;
    const currentX = Number.parseFloat(element.style.getPropertyValue('--tc-pointer-x'));
    const currentY = Number.parseFloat(element.style.getPropertyValue('--tc-pointer-y'));
    const startX = Number.isFinite(currentX) ? currentX : x;
    const startY = Number.isFinite(currentY) ? currentY : y;
    const nextX = startX + (x - startX) * 0.24;
    const nextY = startY + (y - startY) * 0.24;

    element.style.setProperty('--tc-pointer-x', nextX + 'px');
    element.style.setProperty('--tc-pointer-y', nextY + 'px');

    if (Math.abs(x - nextX) > 0.5 || Math.abs(y - nextY) > 0.5) {
        pointerFrame = requestAnimationFrame(animatePointerGlow);
    } else {
        element.style.setProperty('--tc-pointer-x', x + 'px');
        element.style.setProperty('--tc-pointer-y', y + 'px');
    }
}

document.addEventListener('pointermove', event => {
    if (document.body.classList.contains('interactive-effects-off') || event.pointerType === 'touch') return;
    const target = event.target instanceof Element
        ? event.target.closest(INTERACTIVE_WIDGET_SELECTOR)
        : null;
    if (!target) return;
    target.classList.add('tc-pointer-widget');
    const rect = target.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
    const y = Math.max(0, Math.min(rect.height, event.clientY - rect.top));

    if (!pendingPointer || pendingPointer.element !== target) {
        pendingPointer = { element: target, x, y };
        target.style.setProperty('--tc-pointer-x', x + 'px');
        target.style.setProperty('--tc-pointer-y', y + 'px');
        return;
    }

    pendingPointer.x = x;
    pendingPointer.y = y;
    if (!pointerFrame) pointerFrame = requestAnimationFrame(animatePointerGlow);
});
// Keep the filled portion of native range sliders in sync with their value.
function updateRangeProgress(input) {
    const min = Number(input.min || 0);
    const max = Number(input.max || 100);
    const value = Number(input.value || min);
    const progress = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;
    input.style.setProperty('--range-progress', progress + '%');
}
document.querySelectorAll('input[type="range"]').forEach(updateRangeProgress);
document.addEventListener('input', event => {
    if (event.target instanceof HTMLInputElement && event.target.type === 'range') updateRangeProgress(event.target);
});

// INITIALIZATION
setDisabled('launchDota', true);
loadDashboardStatistics();
findDota();