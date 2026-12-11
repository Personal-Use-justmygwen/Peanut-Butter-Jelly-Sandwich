// toast.js - Toast (구 Bind a Few More / 구 Jelly)
// 하는 일: 캐릭터/그룹별로 테마, 연결(프로파일/프리셋+모델), 배경, QR 세트, 추가 CSS를 바인딩
// 설정 키: getAllSettings().toast (구 jelly 또는 단독 확장 char_binder 설정이 있으면 최초 1회 자동 마이그레이션)
// 의존: settings.js

import { extension_settings, getContext, saveMetadataDebounced } from '../../../../extensions.js';
import {
    eventSource,
    event_types,
    getRequestHeaders,
    chat_metadata,
    getCurrentChatId,
    main_api,
} from '../../../../../script.js';
import * as backgroundsModule from '../../../../backgrounds.js';
import { Popup, POPUP_TYPE, POPUP_RESULT } from '../../../../popup.js';
import { getAllSettings, saveSettings } from './settings.js';

const KEY = 'toast';
const OLD_MODULE = 'char_binder'; // 예전 단독 확장 저장 키 (자동 마이그레이션용)
const EXT_NAME = 'Toast :: Binder';
const CSS_TAG_ATTR = 'data-cb-css';
const openCssIds = new Set();
// ST 배경 Lock이 채팅 메타데이터에 저장되는 키 (backgrounds.js 의 BG_METADATA_KEY 와 동일)
const BG_METADATA_KEY = 'custom_background';

const DEFAULTS = {
    defaultEnabled: true,       // 따로 껐켰 설정 안 한 캐릭터의 기본값 (기본 켜짐)
    defaultEnabledGroup: true,  // 따로 껐켰 설정 안 한 그룹의 기본값 (기본 켜짐)
    enabledTargets: {},         // { [characterAvatar | "group:<id>"]: true | false }
    bgColumns: 3,
    bgPreload: false,      // 바인딩된 배경 이미지를 미리 받아 메모리에 잡아 둘지 (기본 꺼짐)
    // { [characterAvatar | "group:<id>"]: { enabled, theme, connMode('preset'|'profile'), profile, preset, source, model, background, qrSets[], cssSnippets[{ id, name, css, enabled }] } }
    bindings: {},
};

let backgroundList = [];   // [{ file, thumb }]
let selectedBg = '';
let qrTimer = null;
let lastQrKey = '';        // "chatId|세트목록" — 이미 QR 연결을 확인한 상태
let refreshTargetFn = null;

// ------------------------------------------------------------------
// 공용 헬퍼
// ------------------------------------------------------------------

// 화면에 보이는지 (jQuery 의 :visible 과 달리 레이아웃을 강제하지 않는다)
function isShown(el) {
    if (!el) return false;
    return typeof el.checkVisibility === 'function' ? el.checkVisibility() : el.getClientRects().length > 0;
}

// Enter / Space 를 누르면 fn 을 부르고 기본 동작은 막는다 (클릭처럼 쓰는 버튼용)
function activateOnKey(e, fn) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    fn();
}

// 팝업 안에 들어갈 내용 틀 (제목 포함). title 은 문자열 또는 노드/jQuery 배열
function createPopupContent(title) {
    const $content = $('<div class="char-binder-settings cb-popup"></div>');
    const $title = $('<h3 class="cb-popup-title"></h3>');
    if (typeof title === 'string') $title.text(title);
    else $title.append(...title);
    return $content.append($title);
}

function createMenuPopup($content, options = {}) {
    return new Popup($content[0], POPUP_TYPE.TEXT, '', { okButton: 'Close', allowVerticalScrolling: true, ...options });
}

function getBackgroundPath(file) {
    if (typeof backgroundsModule.getBackgroundPath === 'function') return backgroundsModule.getBackgroundPath(file);
    return `backgrounds/${encodeURIComponent(file)}`;
}

function plain(v) {
    return String(v ?? '').replace(/[<>]/g, '');
}

const MODEL_NAME_MAX = 200;
function sanitizeModelName(v) {
    return String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MODEL_NAME_MAX);
}

function debounce(fn, ms) {
    let t = null;
    return (...args) => {
        clearTimeout(t);
        t = setTimeout(() => fn(...args), ms);
    };
}

// ------------------------------------------------------------------
// 설정 / 대상 판별
// ------------------------------------------------------------------

// 예전 jelly(바인더) 또는 단독 확장(char_binder)의 설정이 있고 toast 에 아직 바인딩이 없으면 최초 1회 가져온다
function migrateOldSettings() {
    const s = getSettings();
    let changed = false;

    if (!s._migratedFromJelly) {
        const prevJelly = getAllSettings().jelly;
        if (prevJelly && !Object.keys(s.bindings).length) {
            if (typeof prevJelly.defaultEnabled === 'boolean') s.defaultEnabled = prevJelly.defaultEnabled;
            if (typeof prevJelly.defaultEnabledGroup === 'boolean') s.defaultEnabledGroup = prevJelly.defaultEnabledGroup;
            if (typeof prevJelly.bgColumns === 'number') s.bgColumns = prevJelly.bgColumns;
            if (typeof prevJelly.bgPreload === 'boolean') s.bgPreload = prevJelly.bgPreload;
            if (prevJelly.enabledTargets && typeof prevJelly.enabledTargets === 'object') {
                s.enabledTargets = JSON.parse(JSON.stringify(prevJelly.enabledTargets));
            }
            if (prevJelly.bindings && typeof prevJelly.bindings === 'object' && Object.keys(prevJelly.bindings).length) {
                s.bindings = JSON.parse(JSON.stringify(prevJelly.bindings));
            }
        }
        s._migratedFromJelly = true;
        changed = true;
    }

    if (!s._migratedFromCharBinder) {
        const old = extension_settings[OLD_MODULE];
        if (old && !Object.keys(s.bindings).length) {
            if (typeof old.bgColumns === 'number') s.bgColumns = old.bgColumns;
            if (typeof old.bgPreload === 'boolean') s.bgPreload = old.bgPreload;
            if (old.bindings && typeof old.bindings === 'object') {
                s.bindings = JSON.parse(JSON.stringify(old.bindings));
            }
        }
        s._migratedFromCharBinder = true;
        changed = true;
    }

    if (changed) saveSettings();
}

function getSettings() {
    const pantry = getAllSettings();
    if (!pantry[KEY]) pantry[KEY] = {};
    const s = pantry[KEY];
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (s[k] === undefined) s[k] = typeof v === 'object' && v !== null ? JSON.parse(JSON.stringify(v)) : v;
    }
    if (!s.bindings || typeof s.bindings !== 'object') s.bindings = {};
    if (!s.enabledTargets || typeof s.enabledTargets !== 'object') s.enabledTargets = {};
    return s;
}

function getTarget() {
    const ctx = getContext();
    if (ctx.groupId) {
        const group = ctx.groups?.find(g => String(g.id) === String(ctx.groupId));
        return { key: `group:${ctx.groupId}`, name: group?.name ?? `Group ${ctx.groupId}`, isGroup: true };
    }
    if (ctx.characterId !== undefined && ctx.characterId !== null) {
        const ch = ctx.characters?.[ctx.characterId];
        if (ch?.avatar) return { key: ch.avatar, name: ch.name, isGroup: false };
    }
    return null;
}

// 현재(또는 지정한) 캐릭터/그룹의 저장된 바인딩. 없으면 null
function getCurrentBinding(target = getTarget()) {
    return target ? (getSettings().bindings[target.key] ?? null) : null;
}

// key(캐릭터 avatar 또는 "group:<id>")만으로 켜짐 여부를 판정한다.
// 켜짐 판정은 반드시 여기를 거친다 (b.enabled 만 보면 기본값 설정과 어긋남)
function isKeyEnabled(key) {
    const s = getSettings();
    const b = s.bindings[key];
    if (b && b.enabled !== undefined) return b.enabled !== false;
    const val = s.enabledTargets[key];
    if (val !== undefined) return !!val;
    return key.startsWith('group:') ? !!s.defaultEnabledGroup : !!s.defaultEnabled;
}

function isTargetEnabled(target = getTarget()) {
    return !!target && isKeyEnabled(target.key);
}

function setTargetEnabled(target, on) {
    if (!target) return;
    const s = getSettings();
    const b = s.bindings[target.key];
    if (b) b.enabled = !!on;
    s.enabledTargets[target.key] = !!on;
    saveSettings();
}

function isEmptyBinding(b) {
    return !b.theme && b.connMode !== 'profile' && !b.profile && !b.preset && !b.source && !b.model && !b.background && !(b.qrSets ?? []).length && !(b.cssSnippets ?? []).length;
}

// 저장된 설정이 하나라도 있는지. qrNames 는 ST 쪽에 연결된 QR 세트 이름 (캐릭터용)
function hasSavedSettings(b, qrNames = []) {
    return (!!b && !isEmptyBinding(b)) || qrNames.length > 0;
}

// ------------------------------------------------------------------
// Quick Reply
// ------------------------------------------------------------------

function getQrApi() {
    return window.quickReplyApi ?? null;
}

function qrAvailable() {
    return !!getQrApi()?.settings;
}

function listAllQrSets() {
    return getQrApi()?.listSets().map(String) ?? [];
}

function ensureQrDom(cfg) {
    if (cfg && !cfg.setListDom) cfg.setListDom = document.createElement('div');
    return cfg ?? null;
}

function getCharQrConfig(target) {
    const s = getQrApi()?.settings;
    const cfg = s?.charConfig;
    if (!target || target.isGroup || !cfg || s.characterConfigs?.[target.key] !== cfg) return null;
    return ensureQrDom(cfg);
}

function getChatQrConfig() {
    return ensureQrDom(getQrApi()?.settings?.chatConfig);
}

function qrSetNames(cfg) {
    return (cfg?.setList ?? []).map(l => l.set?.name).filter(Boolean);
}

function syncQrConfig(cfg, names, { removeMissing = true } = {}) {
    const api = getQrApi();
    const current = qrSetNames(cfg);
    for (const name of names) {
        if (current.includes(name)) continue;
        const set = api.getSetByName(name);
        if (set) cfg.addSet(set, true);
    }
    if (removeMissing) removeQrNames(cfg, current.filter(n => !names.includes(n)));
}

function releaseGroupQr(names) {
    if (!names.length || !qrAvailable()) return;
    try {
        removeQrNames(getChatQrConfig(), names);
    } catch (err) {
        console.warn(`[${EXT_NAME}] Failed to release group QR sets`, err);
    }
}

function removeQrNames(cfg, names) {
    const api = getQrApi();
    if (!cfg || !api) return;
    const current = qrSetNames(cfg);
    for (const name of names) {
        if (!current.includes(name)) continue;
        const set = api.getSetByName(name);
        if (set) cfg.removeSet(set);
    }
}

function applyGroupQr(b, force = false) {
    const wanted = b?.qrSets ?? [];
    const cfg = getChatQrConfig();
    if (!wanted.length || !cfg) return;

    const key = `${getCurrentChatId()}|${wanted.join('\u0001')}`;
    if (!force && key === lastQrKey) return;
    lastQrKey = key;

    try {
        syncQrConfig(cfg, wanted, { removeMissing: false });
    } catch (err) {
        console.warn(`[${EXT_NAME}] Failed to link group QR sets`, err);
    }
}

function scheduleQr(target, b, delay, force = false) {
    clearTimeout(qrTimer);
    qrTimer = setTimeout(() => {
        if (getTarget()?.key !== target.key) return; // 그 사이 다른 채팅으로 넘어갔으면 적용하지 않음
        if (target.isGroup) applyGroupQr(b, force);
        refreshQrStatus();
    }, delay);
}

// ------------------------------------------------------------------
// 테마 / 프리셋 / 배경 / CSS 적용
// ------------------------------------------------------------------

function switchSelect($sel, wantedText) {
    const sel = $sel[0];
    if (!sel || !wantedText) return false;
    if (sel.selectedOptions[0]?.textContent.trim() === wantedText) return false;
    const opt = Array.from(sel.options).find(o => o.textContent.trim() === wantedText);
    if (!opt) return false;
    $sel.val(opt.value).trigger('change');
    return true;
}

function applyTheme(name) {
    if (switchSelect($('#themes'), name)) scheduleCssBump();
}

function applyPreset(name) {
    if (main_api !== 'openai') return;
    switchSelect($('#settings_preset_openai'), name);
}

const MODEL_FIELD_BY_SOURCE = {
    makersuite: '#model_google_select',
    custom: '#custom_model_id',
    azure_openai: '#azure_openai_model',
};

function findModelField(source) {
    const mapped = MODEL_FIELD_BY_SOURCE[source];
    return (mapped && document.querySelector(mapped))
        ?? document.querySelector(`#model_${CSS.escape(source)}_select`)
        ?? document.querySelector(`#${CSS.escape(source)}_form select[id^="model_"]`);
}

function setModelValue(source, model) {
    const el = findModelField(source);
    if (!el) {
        console.warn(`[${EXT_NAME}] Could not find a model field for source "${source}".`);
        return false;
    }
    if (el.value === model) return false;
    if (el.tagName === 'SELECT') {
        if (!Array.from(el.options).some(o => o.value === model)) {
            const opt = document.createElement('option');
            opt.value = model;
            opt.textContent = model;
            el.append(opt);
        }
        $(el).val(model).trigger('change');
    } else {
        $(el).val(model).trigger('input').trigger('change');
    }
    return true;
}

let modelRunId = 0;

function applyModel(b, delay = 500, notify = true) {
    const runId = ++modelRunId;
    const model = sanitizeModelName(b?.model);
    if (main_api !== 'openai' || !b || (!b.source && !model)) return;
    const name = plain(getTarget()?.name);
    setTimeout(() => safeRun('model', () => {
        if (runId !== modelRunId) return;
        const $src = $('#chat_completion_source');
        let switched = false;
        if (b.source && $src.val() !== b.source && $src.find('option').toArray().some(o => o.value === b.source)) {
            $src.val(b.source).trigger('change');
            switched = true;
        }

        const finish = (modelChanged) => {
            if (!notify || (!switched && !modelChanged)) return;
            const label = $src.find('option:selected').text().trim() || String($src.val() ?? '');
            const dest = plain([label, model].filter(Boolean).join(' / '));
            toastr.info(`${name ? `${name}: ` : ''}switched to ${dest}`, EXT_NAME);
        };

        if (!model) {
            finish(false);
            return;
        }
        const source = $src.val();
        setTimeout(() => safeRun('model', () => {
            if (runId === modelRunId) finish(setModelValue(source, model));
        }), switched ? 400 : 0);
    }), delay);
}

function profilesAvailable() {
    return !!document.getElementById('connection_profiles');
}

function applyProfile(name, notify = true) {
    if (!name || !profilesAvailable()) return;
    if (switchSelect($('#connection_profiles'), name) && notify) {
        const who = plain(getTarget()?.name);
        toastr.info(`${who ? `${who}: ` : ''}switched to profile "${plain(name)}"`, EXT_NAME);
    }
}

function safeRun(label, fn) {
    try { fn(); } catch (err) { console.warn(`[${EXT_NAME}] Failed to apply ${label}`, err); }
}

function applyConnection(b, { delay = 500, notify = true } = {}) {
    const useProfile = b?.connMode === 'profile';
    safeRun('profile', () => applyProfile(useProfile ? b.profile : '', notify));
    safeRun('preset', () => applyPreset(useProfile ? '' : b?.preset));
    safeRun('model', () => applyModel(useProfile ? null : b, delay, notify));
}

function isUrlValue(v) {
    return /^(https?:|data:|\/)/i.test(v);
}

function bgValueToUrl(value) {
    return isUrlValue(value) ? value : getBackgroundPath(value);
}

// ---- ST 배경 Lock 과 직접 연동 ----

function toLockValue(value) {
    return `url("${bgValueToUrl(value).replace(/"/g, '%22')}")`;
}

function parseLock(lock) {
    const m = /^url\((["']?)(.*)\1\)$/.exec(lock.trim());
    if (!m) return null;
    const inner = m[2];
    if (inner.startsWith('backgrounds/')) {
        try { return decodeURIComponent(inner.slice('backgrounds/'.length)); } catch { return null; }
    }
    if (/^https?:/i.test(inner) || inner.startsWith('/')) return inner.replace(/%22/g, '"');
    return null;
}

function getChatLock() {
    return chat_metadata[BG_METADATA_KEY] ?? '';
}

function highlightLocked() {
    $('.bg_example.locked-background').removeClass('locked-background');
    const lock = getChatLock();
    if (!lock) return;
    $('.bg_example').filter(function () { return $(this).data('url') === lock; }).addClass('locked-background');
}

function setChatLock(lockValue) {
    chat_metadata[BG_METADATA_KEY] = lockValue;
    saveMetadataDebounced();
    $('#bg1').css('background-image', lockValue);
    highlightLocked();
}

function clearChatLock() {
    delete chat_metadata[BG_METADATA_KEY];
    saveMetadataDebounced();
    $('#bg1').css('background-image', backgroundsModule.background_settings?.url ?? '');
    highlightLocked();
}

function releaseLockFor(value) {
    if (value && getChatLock() === toLockValue(value)) clearChatLock();
}

const BG_PRELOAD_MAX = 5; // 풀해상도 디코드 비트맵이라 메모리 부담이 커서 낮게 유지
const bgPreloaded = new Map();

function preloadBackground(value) {
    if (!value || !getSettings().bgPreload) return;
    const url = bgValueToUrl(value);
    const existing = bgPreloaded.get(url);
    if (existing) {
        bgPreloaded.delete(url);
        bgPreloaded.set(url, existing);
        return;
    }
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    img.decode().catch(() => {});
    bgPreloaded.set(url, img);
    while (bgPreloaded.size > BG_PRELOAD_MAX) bgPreloaded.delete(bgPreloaded.keys().next().value);
}

let preloadRunId = 0;

function preloadBoundBackgrounds(delay = 1500) {
    const runId = ++preloadRunId;
    const cur = getCurrentBinding();
    const curBg = (cur && isTargetEnabled()) ? cur.background : '';
    const bound = Object.entries(getSettings().bindings)
        .filter(([key, b]) => b.background && isKeyEnabled(key))
        .map(([, b]) => b.background);
    const values = [...new Set([curBg, ...bound].filter(Boolean))].slice(0, BG_PRELOAD_MAX);
    let i = 0;
    const step = () => {
        if (runId !== preloadRunId || i >= values.length || !getSettings().bgPreload) return;
        preloadBackground(values[i++]);
        setTimeout(step, 300);
    };
    setTimeout(step, delay);
}

function applyBackground(value) {
    if (!value || !getCurrentChatId()) return;
    preloadBackground(value);
    const wanted = toLockValue(value);
    const current = getChatLock();
    if (current === wanted) return;
    if (current && parseLock(current) === null) return;
    setChatLock(wanted);
}

function syncBindingFromLock(action) {
    const s = getSettings();
    const target = getTarget();
    const saved = getCurrentBinding(target);
    if (saved?.background && isTargetEnabled(target)) {
        const lock = getChatLock();
        let changed = false;
        if (lock) {
            const file = parseLock(lock);
            if (file && file !== saved.background) {
                saved.background = file;
                changed = true;
            }
        } else if (action === 'unlock') {
            saved.background = '';
            if (isEmptyBinding(saved)) delete s.bindings[target.key];
            changed = true;
        }
        if (changed) {
            saveSettings();
            refreshBgPanel();
            return;
        }
    }
    updateLockStatus();
}

function hookBackgroundPanel() {
    const panel = document.getElementById('Backgrounds');
    if (!panel) {
        console.warn(`[${EXT_NAME}] Could not find #Backgrounds, so background lock sync is disabled.`);
        return;
    }
    const syncLater = debounce(syncBindingFromLock, 150);
    panel.addEventListener('click', (e) => {
        if (!e.target.closest('.bg_example')) return;
        const action = e.target.closest('.jg-button')?.getAttribute('data-action') ?? '';
        if (action && action !== 'lock' && action !== 'unlock') return;
        syncLater(action);
    }, true);
}

function commitBackground(value) {
    const prev = getCurrentBinding()?.background || '';
    if (prev === value) return;
    if (!updateBinding({ background: value })) return;

    if (value) applyBackground(value);
    else releaseLockFor(prev);
    updateLockStatus();
}

// 적용 중인 추가 CSS <style> 들 (목록 순서대로)
const cssEls = new Map();
let appliedCss = [];

function bumpCssToEnd() {
    if (!appliedCss.length) return;
    let node = document.head.lastElementChild;
    let inPlace = true;
    for (let i = appliedCss.length - 1; i >= 0; i--) {
        if (appliedCss[i] !== node) { inPlace = false; break; }
        node = node.previousElementSibling;
    }
    if (!inPlace) appliedCss.forEach(el => document.head.append(el));
}

const scheduleCssBump = debounce(bumpCssToEnd, 200);

function applyCss(snippets = []) {
    const ordered = [];
    const keep = new Set();
    for (const sn of snippets) {
        const css = sn.css ?? '';
        if (!sn.enabled || !css.trim()) continue;
        let el = cssEls.get(sn.id);
        if (!el) {
            el = document.createElement('style');
            el.setAttribute(CSS_TAG_ATTR, sn.id);
            cssEls.set(sn.id, el);
            document.head.append(el);
        }
        if (el.textContent !== css) el.textContent = css;
        keep.add(sn.id);
        ordered.push(el);
    }
    for (const [id, el] of cssEls) {
        if (keep.has(id)) continue;
        el.remove();
        cssEls.delete(id);
    }

    const inOrder = ordered.every((el, i) =>
        i === 0 || (ordered[i - 1].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
    if (!inOrder) ordered.forEach(el => document.head.append(el));
    appliedCss = ordered;
}

function newCssId() {
    return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function applyForCurrent(qrDelay = 700, force = false) {
    clearTimeout(qrTimer); // 이전 대상의 QR 예약이 남아 지금 채팅에 적용되는 것을 막는다
    const target = getTarget();
    const saved = getCurrentBinding(target);
    const b = (saved && isTargetEnabled(target)) ? saved : null;

    safeRun('background', () => applyBackground(b?.background));
    safeRun('theme', () => applyTheme(b?.theme));
    safeRun('connection', () => applyConnection(b));
    safeRun('css', () => applyCss(b?.cssSnippets));
    if (b && target) safeRun('QR', () => scheduleQr(target, b, qrDelay, force));
}

// ------------------------------------------------------------------
// 배경 갤러리
// ------------------------------------------------------------------

function defaultThumb(file) {
    return `thumbnail?type=bg&file=${encodeURIComponent(file)}`;
}

function scrapeBackgrounds() {
    const out = [];
    const seen = new Set();
    document.querySelectorAll('#bg_menu_content .bg_example').forEach(el => {
        const file = el.getAttribute('bgfile');
        if (!file || seen.has(file)) return;
        seen.add(file);

        let thumb = el.querySelector('img')?.src ?? '';
        if (!thumb) {
            const inner = el.querySelector('.bg_example_img') ?? el;
            const bg = inner.style.backgroundImage || getComputedStyle(inner).backgroundImage;
            thumb = /url\(["']?(.*?)["']?\)/.exec(bg)?.[1] ?? '';
        }
        out.push({ file, thumb: thumb || defaultThumb(file) });
    });
    return out;
}

async function fetchBackgroundsFromApi() {
    try {
        const res = await fetch('/api/backgrounds/all', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({}),
        });
        if (!res.ok) throw new Error(res.statusText);
        const data = await res.json();
        const list = Array.isArray(data) ? data : (data.images ?? []);
        return list
            .map(x => typeof x === 'string' ? x : (x.filename ?? x.name ?? x.file))
            .filter(Boolean)
            .map(file => ({ file, thumb: defaultThumb(file) }));
    } catch (err) {
        console.warn(`[${EXT_NAME}] Failed to fetch backgrounds from the API`, err);
        return [];
    }
}

let backgroundListSig = '';

async function loadBackgrounds(force = false) {
    // 개수만 비교하면 이름 변경/교체를 놓치므로 파일명 목록으로 비교
    const sig = Array.from(document.querySelectorAll('#bg_menu_content .bg_example'), (el) => el.getAttribute('bgfile') ?? '').join('\u0001');
    if (!force && backgroundList.length && sig === backgroundListSig) return backgroundList;

    let items = scrapeBackgrounds();
    if (!items.length) {
        items = await fetchBackgroundsFromApi();
    }
    backgroundList = items;
    backgroundListSig = sig;
    return items;
}

const bgItems = new Map();
let bgItemsSource = null;
let bgEmptyEl = null;
let markedBgEl = null;

function ensureBgItems(grid) {
    if (bgItemsSource === backgroundList) return;
    bgItemsSource = backgroundList;
    bgItems.clear();
    markedBgEl = null;

    const frag = document.createDocumentFragment();
    for (const { file, thumb } of backgroundList) {
        const item = document.createElement('div');
        item.className = 'cb-bg-item';
        item.dataset.file = file;
        item.title = file;

        const img = document.createElement('img');
        img.loading = 'lazy';
        img.decoding = 'async';
        img.src = thumb;

        const name = document.createElement('span');
        name.className = 'cb-bg-name';
        name.textContent = file;

        item.append(img, name);
        frag.append(item);
        bgItems.set(file, { el: item, lower: file.toLowerCase() });
    }
    bgEmptyEl = document.createElement('div');
    bgEmptyEl.className = 'cb-bg-empty';
    bgEmptyEl.hidden = true;
    frag.append(bgEmptyEl);
    grid.replaceChildren(frag);
}

function renderBgGrid() {
    const grid = document.getElementById('cb_bg_grid');
    if (!grid) return;
    grid.style.setProperty('--cb-cols', getSettings().bgColumns);
    ensureBgItems(grid);

    const q = $('#cb_bg_search').val().trim().toLowerCase();
    let shown = 0;
    for (const { el, lower } of bgItems.values()) {
        const hide = !!q && !lower.includes(q);
        el.hidden = hide;
        if (!hide) shown++;
    }
    bgEmptyEl.hidden = shown > 0;
    if (!shown) {
        bgEmptyEl.textContent = backgroundList.length
            ? 'No matching backgrounds.'
            : 'Could not load backgrounds. Try "Reload lists".';
    }
    markSelected();
}

function markSelected() {
    markedBgEl?.classList.remove('selected');
    markedBgEl = bgItems.get(selectedBg)?.el ?? null;
    markedBgEl?.classList.add('selected');
}

function updateBgLabel() {
    const url = ($('#cb_bg_url').val() ?? '').trim();
    const value = url || selectedBg;
    $('#cb_bg_current').text(value || '(No change)');
    const $preview = $('#cb_bg_preview');
    if (value) {
        $preview.css('background-image', `url(${JSON.stringify(bgValueToUrl(value))})`).show();
    } else {
        $preview.hide();
    }
}

function updateLockStatus() {
    const lock = getChatLock();
    const text = !lock ? 'None' : (parseLock(lock) ?? '(chat-specific background)');
    $('#cb_bg_lock_status').text(`Current chat lock: ${text}`);
}

function refreshBgUi(b) {
    const bgValue = b?.background ?? '';
    if (bgValue && backgroundList.some(x => x.file === bgValue)) {
        selectedBg = bgValue;
        $('#cb_bg_url').val('');
    } else {
        selectedBg = '';
        $('#cb_bg_url').val(bgValue);
    }
    if (isShown(document.getElementById('cb_bg_grid'))) renderBgGrid();
    updateBgLabel();
    updateLockStatus();
}

function refreshBgPanel() {
    if (!isShown(document.getElementById('cb_bg_grid'))) return updateLockStatus();
    refreshBgUi(getCurrentBinding());
}

// ------------------------------------------------------------------
// QR UI
// ------------------------------------------------------------------

function refreshQrStatus(force = false) {
    const $status = $('#cb_qr_status');
    if (!force && !isShown($status[0])) return;
    const api = getQrApi();
    if (!api?.settings) {
        $status.text('Quick Reply extension not found (it may be disabled).');
        return;
    }
    const target = getTarget();
    const join = (list) => list.join(', ') || 'None';
    const parts = [`Global: ${join(api.listGlobalSets())}`];
    if (target && !target.isGroup) parts.push(`Character: ${join(qrSetNames(getCharQrConfig(target)))}`);
    parts.push(`Current chat: ${join(api.listChatSets())}`);
    $status.text(parts.join('  |  '));
}

let qrUiReady = false;
let refreshSeq = 0;

function renderQrList(target, groupSelected) {
    const $list = $('#cb_qr_list').empty();
    const $hint = $('#cb_qr_hint');
    qrUiReady = false;

    if (!qrAvailable()) {
        $hint.text('');
        refreshQrStatus(true);
        return;
    }

    let selected;
    if (target.isGroup) {
        $hint.text('Groups have no Character QR sets, so checked sets are linked to the chat automatically whenever you open a chat in this group.');
        selected = groupSelected;
    } else {
        $hint.text('Checked sets are applied immediately to ST\'s Character Quick Reply Set.');
        const cfg = getCharQrConfig(target);
        if (!cfg) {
            $list.append($('<div class="cb-hint">').text('Character QR settings are still loading. Please try "Reload lists" in a moment.'));
            refreshQrStatus(true);
            return;
        }
        selected = qrSetNames(cfg);
    }
    qrUiReady = true;

    const all = listAllQrSets();
    if (!all.length) {
        $list.append($('<div class="cb-hint">').text('No Quick Reply sets found.'));
    }
    const selectedSet = new Set(selected);
    const frag = document.createDocumentFragment();
    for (const name of all) {
        const label = document.createElement('label');
        label.className = 'checkbox_label';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.value = name;
        cb.checked = selectedSet.has(name);
        const text = document.createElement('span');
        text.textContent = name;
        label.append(cb, text);
        frag.append(label);
    }
    $list[0].append(frag);
    refreshQrStatus(true);
}

// ------------------------------------------------------------------
// UI
// ------------------------------------------------------------------

const selectFilledFrom = {};

function makeOption(value, text) {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = text;
    return o;
}

// 원본 <option> 들의 value+text 를 이어 붙인 시그니처 (개수만 비교하면 이름 변경을 놓친다)
function optionsSignature(nodes) {
    return Array.from(nodes, (o) => `${o.value}\u0002${o.textContent.trim()}`).join('\u0001');
}

function fillSelectFrom(selector, sourceSelector, emptyLabel, force, skipEmptyValue = false) {
    const targetEl = document.querySelector(selector);
    if (!targetEl) return;
    const source = document.querySelectorAll(`${sourceSelector} option`);
    const sig = optionsSignature(source);
    if (!force && selectFilledFrom[selector] === sig) return;
    selectFilledFrom[selector] = sig;

    const frag = document.createDocumentFragment();
    frag.append(makeOption('', emptyLabel));
    for (const o of source) {
        const text = o.textContent.trim();
        if (text && !(skipEmptyValue && o.value === '')) frag.append(makeOption(text, text));
    }
    targetEl.replaceChildren(frag);
}

function fillSourceSelect(force) {
    const targetEl = document.querySelector('#cb_source');
    if (!targetEl) return;
    const source = document.querySelectorAll('#chat_completion_source option');
    const sig = optionsSignature(source);
    if (!force && selectFilledFrom['#cb_source'] === sig) return;
    selectFilledFrom['#cb_source'] = sig;

    const frag = document.createDocumentFragment();
    frag.append(makeOption('', '(No change)'));
    for (const o of source) {
        const text = o.textContent.trim();
        if (o.value && text) frag.append(makeOption(o.value, text));
    }
    targetEl.replaceChildren(frag);
}

async function refreshUI(force = false, reloadBg = false, only = null) {
    const panel = document.getElementById(`pbj-panel-${KEY}`) || document.querySelector('.char-binder-settings');
    if (!force && !isShown(panel)) return;

    const seq = ++refreshSeq;
    const s = getSettings();
    const target = getTarget();
    const want = (section) => !only || only === section;

    $('#cb_editor').toggle(!!target);
    if (!target) return;

    const b = getCurrentBinding(target) ?? {};

    if (want('theme')) {
        fillSelectFrom('#cb_theme', '#themes', '(No change)', reloadBg);
        $('#cb_theme').val(b.theme ?? '');
    }
    if (want('conn')) {
        const hasProfiles = profilesAvailable();
        fillSelectFrom('#cb_profile', '#connection_profiles', '(No change)', reloadBg, true);
        fillSelectFrom('#cb_preset', '#settings_preset_openai', '(No change)', reloadBg);
        fillSourceSelect(reloadBg);
        $('#cb_profile').val(b.profile ?? '');
        $('#cb_preset').val(b.preset ?? '');
        $('#cb_source').val(b.source ?? '');
        $('#cb_model').val(b.model ?? '');
        $('#cb_profile_hint').text(hasProfiles
            ? 'Switches to this saved Connection Profile (API, model, templates, etc.).'
            : 'The Connection Profiles extension was not found (it may be disabled).');
        $('input[name="cb_conn_mode"][value="profile"]').prop('disabled', !hasProfiles);
        setConnMode(hasProfiles ? (b.connMode ?? 'preset') : 'preset');
    }
    if (want('bg')) {
        const bgBox = document.getElementById('cb_box_bg');
        if (only === 'bg' || reloadBg || (bgBox && !bgBox.classList.contains('cb-collapsed'))) {
            await loadBackgrounds(reloadBg);
            if (seq !== refreshSeq || getTarget()?.key !== target.key) return;
            $('#cb_bg_cols').val(s.bgColumns);
            $('#cb_bg_preload').prop('checked', s.bgPreload);
            refreshBgUi(b);
        }
    }
    if (want('qr')) renderQrList(target, b.qrSets ?? []);
    if (want('css')) renderCssList(b);
}

// ---- 항목별 즉시 반영 ----

function updateBinding(patch) {
    const s = getSettings();
    const target = getTarget();
    if (!target) return false;
    const b = getCurrentBinding(target)
        ?? { enabled: isTargetEnabled(target), theme: '', connMode: $('input[name="cb_conn_mode"]:checked').val() || 'preset', profile: '', preset: '', source: '', model: '', background: '', qrSets: [], cssSnippets: [] };
    Object.assign(b, patch);
    if (isEmptyBinding(b)) {
        delete s.bindings[target.key];
    } else {
        s.bindings[target.key] = b;
        s.enabledTargets[target.key] = b.enabled !== false;
    }
    saveSettings();
    refreshTargetFn?.();
    return true;
}

function commitTheme(value) {
    if (!updateBinding({ theme: value })) return;
    applyTheme(value);
}

function commitPreset(value) {
    if (!updateBinding({ preset: value })) return;
    applyPreset(value);
}

function commitModel(patch) {
    if (!updateBinding(patch)) return;
    const b = getCurrentBinding();
    applyModel(isTargetEnabled() && b?.connMode !== 'profile' ? b : null, 0, false);
}

function commitProfile(value) {
    if (!updateBinding({ profile: value })) return;
    if (isTargetEnabled()) applyProfile(value, false);
}

function setConnMode(mode) {
    const useProfile = mode === 'profile';
    $(`input[name="cb_conn_mode"][value="${useProfile ? 'profile' : 'preset'}"]`).prop('checked', true);
    for (const [id, off] of [['cb_conn_profile_item', !useProfile], ['cb_conn_preset_item', useProfile]]) {
        const el = document.getElementById(id);
        if (!el) continue;
        el.inert = off;
        el.classList.toggle('cb-disabled', off);
    }
}

function commitConnMode(mode) {
    setConnMode(mode);
    if (!updateBinding({ connMode: mode })) return;
    const b = getCurrentBinding();
    applyConnection(isTargetEnabled() ? b : null, { delay: 0 });
}

// ---- 추가 CSS ----

function renderCssList(b) {
    const list = document.getElementById('cb_css_list');
    if (!list) return;
    const snippets = b?.cssSnippets ?? [];
    if (!snippets.length) {
        const empty = document.createElement('div');
        empty.className = 'cb-css-empty';
        empty.textContent = 'No CSS snippets yet. Use the button below to add one.';
        list.replaceChildren(empty);
        return;
    }
    const tpl = document.getElementById('cb_css_card_tpl').content.firstElementChild;
    const frag = document.createDocumentFragment();
    for (const sn of snippets) {
        const card = tpl.cloneNode(true);
        const open = openCssIds.has(sn.id);
        card.dataset.id = sn.id;
        card.classList.toggle('cb-open', open);
        card.querySelector('.cb-css-title').textContent = sn.name || '(Untitled)';
        card.querySelector('.cb-css-name-input').value = sn.name ?? '';
        card.querySelector('.cb-css-on').checked = !!sn.enabled;
        if (open) fillCssText($(card), sn);
        frag.append(card);
    }
    list.replaceChildren(frag);
}

function fillCssText($card, sn) {
    const ta = $card.find('.cb-css-text')[0];
    if (ta.dataset.filled) return;
    ta.value = sn.css;
    ta.dataset.filled = '1';
}

function startCssRename($card) {
    const $input = $card.find('.cb-css-name-input');
    $input.data('orig', $input.val().trim());
    $card.addClass('cb-renaming');
    $input.trigger('focus').trigger('select');
}

function commitSnippet(id, patch, bindingKey) {
    const currentKey = getTarget()?.key;
    const key = bindingKey ?? currentKey;
    const b = key ? getSettings().bindings[key] : null;
    const sn = b?.cssSnippets?.find(x => x.id === id);
    if (!sn) return;
    Object.assign(sn, patch);
    saveSettings();
    if (key === currentKey) applyCss(b.cssSnippets);
}

function addCssSnippet() {
    const target = getTarget();
    if (!target) return;
    const existing = getCurrentBinding(target)?.cssSnippets ?? [];
    const sn = { id: newCssId(), name: `CSS ${existing.length + 1}`, css: '', enabled: true };
    if (!updateBinding({ cssSnippets: [...existing, sn] })) return;
    openCssIds.add(sn.id);
    renderCssList(getCurrentBinding());
    startCssRename($(`#cb_css_list .cb-css-card[data-id="${sn.id}"]`));
}

async function deleteCssSnippet(id) {
    const sn = getCurrentBinding()?.cssSnippets?.find(x => x.id === id);
    if (!sn) return;
    const $msg = $('<div></div>').text(`Delete the CSS snippet "${sn.name || '(Untitled)'}"?`);
    const ok = await new Popup($msg[0], POPUP_TYPE.CONFIRM, '', { okButton: 'Delete', cancelButton: 'Cancel' }).show();
    if (ok !== POPUP_RESULT.AFFIRMATIVE) return;

    // 팝업이 열려 있는 동안 대상이 바뀌었을 수 있으니 다시 읽는다
    const b = getCurrentBinding();
    if (!b?.cssSnippets?.some(x => x.id === id)) return;
    const rest = b.cssSnippets.filter(x => x.id !== id);
    openCssIds.delete(id);
    updateBinding({ cssSnippets: rest });
    applyCss(rest);
    renderCssList(getCurrentBinding());
}

function commitQr() {
    const target = getTarget();
    if (!target || !qrUiReady || !qrAvailable()) return;
    const checked = $('#cb_qr_list input:checked').map((_, el) => el.value).get();
    try {
        if (target.isGroup) {
            const prev = getCurrentBinding(target)?.qrSets ?? [];
            updateBinding({ qrSets: checked });
            const cfg = getChatQrConfig();
            if (cfg) {
                removeQrNames(cfg, prev.filter(n => !checked.includes(n)));
                syncQrConfig(cfg, checked, { removeMissing: false });
            }
        } else {
            const cfg = getCharQrConfig(target);
            if (!cfg) {
                toastr.warning('Character QR settings have not loaded yet, so the change could not be applied. Please try again in a moment.', EXT_NAME);
                return;
            }
            syncQrConfig(cfg, checked);
        }
    } catch (err) {
        console.warn(`[${EXT_NAME}] Failed to apply QR sets`, err);
        toastr.error('Something went wrong while applying QR sets. Please check the console.', EXT_NAME);
    }
    refreshQrStatus(true);
}

async function clearBinding() {
    const s = getSettings();
    const target = getTarget();
    if (!target) return;

    const old = getCurrentBinding(target) ?? {};
    delete s.bindings[target.key];
    delete s.enabledTargets[target.key];
    for (const sn of old.cssSnippets ?? []) openCssIds.delete(sn.id);
    saveSettings();

    releaseLockFor(old.background);
    if (target.isGroup) releaseGroupQr(old.qrSets ?? []);

    applyForCurrent(0, true);
    refreshTargetFn?.();
    refreshUI(true);
    toastr.info(`Removed the binding for ${plain(target.name)}.`, EXT_NAME);
}

function findOrphanBindings() {
    const ctx = getContext();
    const avatars = new Set(ctx.characters.map(c => c.avatar));
    const groups = ctx.groups ?? [];
    const groupIds = new Set(groups.map(g => String(g.id)));
    return Object.keys(getSettings().bindings).filter(key => {
        if (key.startsWith('group:')) {
            return groups.length > 0 && !groupIds.has(key.slice('group:'.length));
        }
        return !avatars.has(key);
    });
}

async function cleanupOrphanBindings() {
    if (!getContext().characters.length) {
        toastr.warning('The character list has not loaded yet. Please try again in a moment.', EXT_NAME);
        return;
    }
    const orphans = findOrphanBindings();
    if (!orphans.length) {
        toastr.info('Nothing to clean up.', EXT_NAME);
        return;
    }

    const $content = createPopupContent('Clean Up Leftover Settings');
    $content.append($('<div class="cb-menu-hint"></div>').text(`Remove saved settings for ${orphans.length} deleted character(s) or group(s)?`));
    const $list = $('<div class="cb-orphan-list"></div>').appendTo($content);
    for (const key of orphans) {
        const label = key.startsWith('group:') ? `Group (${key.slice('group:'.length)})` : key.replace(/\.[^.]+$/, '');
        $list.append($('<div></div>').text(label));
    }

    const ok = await new Popup($content[0], POPUP_TYPE.CONFIRM, '', {
        okButton: 'Clean up', cancelButton: 'Cancel', allowVerticalScrolling: true,
    }).show();
    if (ok !== POPUP_RESULT.AFFIRMATIVE) return;

    const s = getSettings();
    const shown = new Set(orphans);
    const stale = findOrphanBindings().filter(key => shown.has(key));
    for (const key of stale) {
        delete s.bindings[key];
        delete s.enabledTargets[key];
    }
    saveSettings();
    toastr.success(`Removed ${stale.length} leftover setting(s).`, EXT_NAME);
}

const PANEL_HTML = `
<div id="cb_editor">
    <fieldset data-cb-section="theme" data-cb-icon="fa-solid fa-palette" data-cb-label="UI Theme" class="cb-box">
        <legend><i class="fa-solid fa-palette"></i>UI Theme</legend>
        <div class="cb-item">
            <select id="cb_theme" class="text_pole"></select>
        </div>
    </fieldset>

    <fieldset data-cb-section="conn" data-cb-icon="fa-solid fa-plug" data-cb-label="Connection" class="cb-box">
        <legend><i class="fa-solid fa-plug"></i>Connection</legend>
        <div class="cb-item">
            <div class="cb-mode">
                <label class="cb-mode-opt"><input type="radio" name="cb_conn_mode" value="profile"><span>Connection Profile</span></label>
                <label class="cb-mode-opt"><input type="radio" name="cb_conn_mode" value="preset" checked><span>Preset + Model</span></label>
            </div>
            <small class="cb-desc">Only the selected mode is applied. Settings in the other mode are kept but ignored.</small>
        </div>
        <div class="cb-item" id="cb_conn_profile_item">
            <div class="cb-sub-title">Connection Profile</div>
            <select id="cb_profile" class="text_pole"></select>
            <small id="cb_profile_hint" class="cb-hint"></small>
        </div>
        <div class="cb-item" id="cb_conn_preset_item">
            <div class="cb-sub-title">Preset + Model</div>
            <select id="cb_preset" class="text_pole"></select>
            <select id="cb_source" class="text_pole"></select>
            <input id="cb_model" class="text_pole" type="text" autocomplete="off"
                   placeholder="Model name (type the provider's model ID exactly)" />
            <small class="cb-hint">Chat Completion only. Applied in this order: preset, source, model. Leave the source on "(No change)" to enter a model for whichever source is active.</small>
        </div>
    </fieldset>

    <fieldset data-cb-section="bg" data-cb-icon="fa-solid fa-image" data-cb-label="Background" id="cb_box_bg" class="cb-box cb-collapsible cb-collapsed">
        <legend class="cb-toggle" tabindex="0" role="button" aria-expanded="false"><i class="fa-solid fa-image"></i>Background<i class="fa-solid fa-chevron-right cb-chevron"></i></legend>
        <div class="cb-item">
            <div id="cb_bg_preview" class="cb-bg-preview"></div>
            <div class="cb-bg-selected">Selected: <b id="cb_bg_current"></b></div>
            <div class="cb-row">
                <input id="cb_bg_search" class="text_pole" type="text" placeholder="Search backgrounds..." />
                <input id="cb_bg_cols" type="range" min="2" max="5" step="1" title="Thumbnail size (columns)" />
            </div>
            <div id="cb_bg_grid" class="cb-bg-grid"></div>
            <input id="cb_bg_url" class="text_pole" type="text"
                   placeholder="Or enter an image URL directly (takes priority if filled)" />
            <small id="cb_bg_lock_status" class="cb-hint"></small>
        </div>
        <div class="cb-item">
            <label class="cb-opt" for="cb_bg_preload">
                <span class="cb-opt-title">Preload backgrounds</span>
                <span class="cb-switch"><input type="checkbox" id="cb_bg_preload"><span class="cb-slider"></span></span>
            </label>
            <small class="cb-desc">Keeps bound background images loaded in memory (up to the 5 most recent) so backgrounds switch faster when you change characters. Note: this uses extra memory.</small>
        </div>
        <small class="cb-desc cb-fold-hint">Choose a background image and preview it.</small>
    </fieldset>

    <fieldset data-cb-section="qr" data-cb-icon="fa-solid fa-bolt" data-cb-label="Quick Reply Sets" id="cb_box_qr" class="cb-box cb-collapsible cb-collapsed">
        <legend class="cb-toggle" tabindex="0" role="button" aria-expanded="false"><i class="fa-solid fa-bolt"></i>Quick Reply Sets<i class="fa-solid fa-chevron-right cb-chevron"></i></legend>
        <div class="cb-item">
            <small id="cb_qr_status" class="cb-hint"></small>
            <div id="cb_qr_list" class="cb-qr-list"></div>
            <small id="cb_qr_hint" class="cb-hint"></small>
        </div>
        <small class="cb-desc cb-fold-hint">Quick Reply sets to link to this character.</small>
    </fieldset>

    <fieldset data-cb-section="css" data-cb-icon="fa-solid fa-code" data-cb-label="Additional Custom CSS" class="cb-box cb-collapsible cb-collapsed">
        <legend class="cb-toggle" tabindex="0" role="button" aria-expanded="false"><i class="fa-solid fa-code"></i>Additional Custom CSS<i class="fa-solid fa-chevron-right cb-chevron"></i></legend>
        <div class="cb-item">
            <template id="cb_css_card_tpl">
                <div class="cb-css-card">
                    <div class="cb-css-head">
                        <div class="cb-css-name" role="button" tabindex="0">
                            <i class="fa-solid fa-chevron-right cb-css-chevron"></i>
                            <span class="cb-css-title"></span>
                        </div>
                        <input type="text" class="text_pole cb-css-name-input" placeholder="Name" />
                        <i class="fa-solid fa-pencil cb-css-edit" role="button" tabindex="0" title="Rename"></i>
                        <i class="fa-solid fa-trash-can cb-css-del" role="button" tabindex="0" title="Delete"></i>
                        <span class="cb-switch"><input type="checkbox" class="cb-css-on"><span class="cb-slider"></span></span>
                    </div>
                    <div class="cb-css-body">
                        <textarea class="text_pole textarea_compact cb-css-text" rows="6"
                                  placeholder="e.g. #chat { font-family: serif; }"></textarea>
                    </div>
                </div>
            </template>
            <div id="cb_css_list" class="cb-css-list"></div>
            <div id="cb_css_add" class="menu_button menu_button_icon cb-css-add">
                <i class="fa-solid fa-plus"></i><span>Add CSS</span>
            </div>
            <small class="cb-desc">Applied after the theme's Custom CSS. If selectors match, this takes priority.</small>
        </div>
        <small class="cb-desc cb-fold-hint">CSS snippets that apply only to this character (applied after the theme CSS).</small>
    </fieldset>

    <fieldset class="cb-box cb-collapsible cb-collapsed">
        <legend class="cb-toggle" tabindex="0" role="button" aria-expanded="false"><i class="fa-solid fa-sliders"></i>Other Settings<i class="fa-solid fa-chevron-right cb-chevron"></i></legend>
        <div class="cb-item">
            <label class="cb-opt" for="cb_default_on">
                <span class="cb-opt-title">Default on for characters</span>
                <span class="cb-switch"><input type="checkbox" id="cb_default_on"><span class="cb-slider"></span></span>
            </label>
            <small class="cb-desc">Enables Toast automatically for characters you haven't toggled individually.</small>
        </div>
        <div class="cb-item">
            <label class="cb-opt" for="cb_default_group_on">
                <span class="cb-opt-title">Default on for groups</span>
                <span class="cb-switch"><input type="checkbox" id="cb_default_group_on"><span class="cb-slider"></span></span>
            </label>
            <small class="cb-desc">Enables Toast automatically for groups you haven't toggled individually.</small>
        </div>
        <small class="cb-desc cb-fold-hint">Click to expand: default activation for characters and groups.</small>
    </fieldset>

    <div class="cb-buttons">
        <div id="cb_clear" class="menu_button menu_button_icon">
            <i class="fa-solid fa-trash-can"></i><span>Delete binding</span>
        </div>
        <div id="cb_reload" class="menu_button menu_button_icon">
            <i class="fa-solid fa-rotate"></i><span>Reload lists</span>
        </div>
    </div>
</div>

<div class="cb-buttons">
    <div id="cb_cleanup" class="menu_button menu_button_icon" title="Remove settings left behind by deleted characters or groups">
        <i class="fa-solid fa-broom"></i><span>Clean up leftover settings</span>
    </div>
</div>`;

function buildUI() {
    const wrap = document.createElement('div');
    wrap.id = `pbj-${KEY}-settings`;
    wrap.className = 'char-binder-settings';
    wrap.innerHTML = PANEL_HTML;

    const slot = document.getElementById(`pbj-panel-${KEY}`);
    if (slot) {
        slot.replaceChildren(wrap);
    } else {
        const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!host || document.getElementById(wrap.id)) return;
        const drawer = document.createElement('div');
        drawer.className = 'inline-drawer';
        drawer.innerHTML = `
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>${EXT_NAME}</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content"></div>`;
        drawer.querySelector('.inline-drawer-content').append(wrap);
        host.append(drawer);
    }

    // 상단 카드 머리(plate.js)의 스위치를 현재 캐릭터/그룹별 적용 토글로 연결한다
    const card = document.querySelector(`.pbj-mod[data-pbj-card="${KEY}"]`);
    const tab = document.querySelector(`.pbj-tab[data-pbj-tab="${KEY}"]`);
    const headTitle = card?.querySelector('.pbj-mod-head .pbj-head');
    const headDesc = card?.querySelector('.pbj-mod-head .pbj-desc');
    const headSwitch = card?.querySelector(`input[data-pbj-target="${KEY}"]`);
    const body = card?.querySelector('.pbj-mod-body');

    const refreshTarget = () => {
        const target = getTarget();
        if (!card || !headSwitch) return;
        const on = isTargetEnabled(target);

        headSwitch.disabled = !target;
        headSwitch.checked = on;
        card.classList.toggle('pbj-off', !on);
        if (body) body.inert = !on;
        tab?.classList.toggle('pbj-tab-off', !on);

        if (headTitle) {
            headTitle.textContent = target ? `Toast :: ${target.name}` : 'Toast :: Binder';
        }
        if (headDesc) {
            headDesc.textContent = target
                ? `Bind theme, connection, background, QR & CSS (applies to this ${target.isGroup ? 'group' : 'character'} only)`
                : 'No character selected · Open a chat to toggle';
        }
    };
    refreshTargetFn = refreshTarget;

    headSwitch?.addEventListener('change', () => {
        const target = getTarget();
        if (!target) return;
        setTargetEnabled(target, headSwitch.checked);
        refreshTarget();
        applyForCurrent(0, true);
    });

    tab?.addEventListener('click', () => {
        if (!tab.classList.contains('pbj-tab-active')) return;
        refreshTarget();
        refreshUI(true);
    });

    for (const [id, key] of [
        ['cb_default_on', 'defaultEnabled'],
        ['cb_default_group_on', 'defaultEnabledGroup'],
    ]) {
        const el = wrap.querySelector(`#${id}`);
        el.checked = !!getSettings()[key];
        el.addEventListener('change', () => {
            getSettings()[key] = el.checked;
            saveSettings();
            refreshTarget();
        });
    }

    $('#cb_bg_preload').on('change', function () {
        const s = getSettings();
        s.bgPreload = $(this).prop('checked');
        saveSettings();
        if (s.bgPreload) {
            preloadBackground(getCurrentBinding()?.background);
            preloadBoundBackgrounds(0);
        } else {
            preloadRunId++;
            bgPreloaded.clear();
        }
    });

    $('#cb_bg_grid').on('click', '.cb-bg-item', function () {
        const file = this.dataset.file;
        selectedBg = (selectedBg === file) ? '' : file;
        $('#cb_bg_url').val('');
        markSelected();
        updateBgLabel();
        commitBackground(selectedBg);
    });
    $('#cb_bg_search').on('input', debounce(renderBgGrid, 150));
    $('#cb_bg_cols').on('input', function () {
        const cols = Number($(this).val());
        getSettings().bgColumns = cols; // 값은 즉시 반영하고, 저장은 손을 뗀 뒤(change)에만
        document.getElementById('cb_bg_grid')?.style.setProperty('--cb-cols', cols);
    }).on('change', () => saveSettings());

    const updateBgLabelDebounced = debounce(updateBgLabel, 400);
    $('#cb_bg_url').on('input', () => {
        if ($('#cb_bg_url').val().trim() && selectedBg) {
            selectedBg = '';
            markSelected();
        }
        updateBgLabelDebounced();
    });
    $('#cb_bg_url').on('change', () => {
        updateBgLabel();
        commitBackground($('#cb_bg_url').val().trim() || selectedBg);
    });

    $('#cb_theme').on('change', function () { commitTheme($(this).val()); });
    $('#cb_preset').on('change', function () { commitPreset($(this).val()); });
    $('#cb_profile').on('change', function () { commitProfile($(this).val()); });
    $('input[name="cb_conn_mode"]').on('change', function () { commitConnMode($(this).val()); });
    $('#cb_source').on('change', function () { commitModel({ source: $(this).val() }); });
    $('#cb_model').on('change', function () {
        const model = sanitizeModelName($(this).val());
        $(this).val(model);
        commitModel({ model });
    });
    $('#cb_qr_list').on('change', 'input[type="checkbox"]', commitQr);
    $('#cb_css_add').on('click', addCssSnippet);

    const cssTimers = {};
    const cssPending = {};
    const debounceCss = (id, key, patch) => {
        const timerKey = id + key;
        clearTimeout(cssTimers[timerKey]);
        cssPending[timerKey] = { id, patch, bindingKey: getTarget()?.key };
        cssTimers[timerKey] = setTimeout(() => {
            const job = cssPending[timerKey];
            delete cssTimers[timerKey];
            delete cssPending[timerKey];
            if (job) commitSnippet(job.id, job.patch, job.bindingKey);
        }, 400);
    };
    // 입력 직후 창을 닫아도 마지막 수정이 사라지지 않게 대기 중인 것을 즉시 확정
    window.addEventListener('pagehide', () => {
        for (const k of Object.keys(cssTimers)) {
            clearTimeout(cssTimers[k]);
            delete cssTimers[k];
            const job = cssPending[k];
            delete cssPending[k];
            if (job) commitSnippet(job.id, job.patch, job.bindingKey);
        }
    });
    const cardId = (el) => $(el).closest('.cb-css-card').attr('data-id');
    $('#cb_css_list')
        .on('click', '.cb-css-name', function () {
            const id = cardId(this);
            const $card = $(this).closest('.cb-css-card');
            if ($card.toggleClass('cb-open').hasClass('cb-open')) {
                openCssIds.add(id);
                const sn = getCurrentBinding()?.cssSnippets?.find(x => x.id === id);
                if (sn) fillCssText($card, sn);
            } else {
                openCssIds.delete(id);
            }
        })
        .on('keydown', '.cb-css-name, .cb-css-del, .cb-css-edit', function (e) {
            activateOnKey(e, () => $(this).trigger('click'));
        })
        .on('click', '.cb-css-del', function () { deleteCssSnippet(cardId(this)); })
        .on('change', '.cb-css-on', function () { commitSnippet(cardId(this), { enabled: $(this).prop('checked') }); })
        .on('click', '.cb-css-edit', function () { startCssRename($(this).closest('.cb-css-card')); })
        .on('keydown', '.cb-css-name-input', function (e) {
            if (e.key === 'Enter') { e.preventDefault(); this.blur(); }
            else if (e.key === 'Escape') { e.preventDefault(); $(this).val($(this).data('orig')); this.blur(); }
        })
        .on('focusout', '.cb-css-name-input', function () {
            const $input = $(this);
            const $card = $input.closest('.cb-css-card');
            if (!$card.hasClass('cb-renaming')) return;
            const name = $input.val().trim();
            const changed = name !== $input.data('orig');
            $input.data('orig', name).val(name);
            $card.removeClass('cb-renaming');
            $card.find('.cb-css-title').text(name || '(Untitled)');
            if (changed) commitSnippet(cardId(this), { name });
        })
        .on('input', '.cb-css-text', function () {
            debounceCss(cardId(this), 'css', { css: $(this).val() });
        });

    $('#cb_clear').on('click', clearBinding);
    $('#cb_cleanup').on('click', cleanupOrphanBindings);
    $('#cb_reload').on('click', () => refreshUI(true, true));

    for (const box of wrap.querySelectorAll('.cb-collapsible')) {
        const head = box.querySelector('.cb-toggle');
        const toggle = () => {
            const collapsed = box.classList.toggle('cb-collapsed');
            head.setAttribute('aria-expanded', String(!collapsed));
            if (!collapsed && box.id === 'cb_box_qr') refreshQrStatus(true);
            if (!collapsed && box.id === 'cb_box_bg') refreshUI(true, false, 'bg');
        };
        head.addEventListener('click', toggle);
        head.addEventListener('keydown', (e) => activateOnKey(e, toggle));
        box.querySelector('.cb-fold-hint')?.addEventListener('click', toggle);
    }

    refreshTarget();
}

// ------------------------------------------------------------------
// 캐릭터 편집 화면 바로가기 (별 버튼 옆 이글루 아이콘 → ST 팝업 → 항목별 설정)
// ------------------------------------------------------------------

let quickMenuBusy = false;

function sectionInfo(box) {
    const { cbSection: section, cbIcon: icon, cbLabel: label } = box.dataset;
    return { section, icon, label };
}

function makeMenuItem(icon, label, onClick, { dim = false, note = '' } = {}) {
    const $item = $('<div class="cb-menu-item" role="button" tabindex="0"></div>')
        .append($('<i></i>').addClass(icon), $('<span class="cb-menu-label"></span>').text(label));
    if (note) $item.append($('<small class="cb-menu-note"></small>').text(note));
    if (dim) $item.addClass('cb-dim');
    return $item
        .on('click', onClick)
        .on('keydown', function (e) {
            activateOnKey(e, () => $(this).trigger('click'));
        });
}

async function openQuickMenu() {
    const target = getTarget();
    if (!target || quickMenuBusy) return;
    if (!isTargetEnabled(target)) {
        toastr.info(`Toast is turned off for ${plain(target.name)}. Turn it on in the Toast card first.`, EXT_NAME);
        return;
    }
    quickMenuBusy = true;
    try {
        if (target.isGroup) {
            const pick = await openGroupMenu(target);
            if (!pick) return;
            if (pick.kind === 'member') {
                await importMemberBinding(pick.avatar, pick.name);
                return;
            }
        }
        await openSectionMenu(target);
    } finally {
        quickMenuBusy = false;
    }
}

async function openSectionMenu(target) {
    const $content = createPopupContent(target.name);
    const $list = $('<div class="cb-menu-list"></div>').appendTo($content);

    const popup = createMenuPopup($content);
    let chosen = null;

    document.querySelectorAll('#cb_editor > .cb-box[data-cb-section]').forEach((box) => {
        const { section, icon, label } = sectionInfo(box);
        makeMenuItem(icon, label, () => { chosen = section; popup.complete(POPUP_RESULT.AFFIRMATIVE); }).appendTo($list);
    });

    await popup.show();
    if (chosen) await openSectionPopup(chosen);
}

function getGroupMembers() {
    const ctx = getContext();
    const group = ctx.groups?.find(g => String(g.id) === String(ctx.groupId));
    return (group?.members ?? []).map((avatar) => {
        const ch = ctx.characters?.find(c => c.avatar === avatar);
        return { avatar, name: ch?.name ?? String(avatar).replace(/\.[^.]+$/, '') };
    });
}

function getCharacterQrNames(avatar) {
    const names = new Set(getSettings().bindings[avatar]?.qrSets ?? []);
    const cfg = getQrApi()?.settings?.characterConfigs?.[avatar];
    for (const l of cfg?.setList ?? []) {
        const n = l.set?.name;
        if (n) names.add(n);
    }
    return [...names];
}

async function openGroupMenu(target) {
    const members = getGroupMembers();
    const $content = createPopupContent(target.name);
    $content.append($('<div class="cb-menu-hint"></div>').text('Select a member to import that character\'s settings into this group.'));
    const $list = $('<div class="cb-menu-list"></div>').appendTo($content);

    const popup = createMenuPopup($content);
    let picked = null;
    const pick = (value) => { picked = value; popup.complete(POPUP_RESULT.AFFIRMATIVE); };

    if (!members.length) $list.append($('<div class="cb-menu-hint"></div>').text('No members.'));
    for (const m of members) {
        const has = hasSavedSettings(getSettings().bindings[m.avatar], getCharacterQrNames(m.avatar));
        makeMenuItem('fa-solid fa-user', m.name, () => pick({ kind: 'member', ...m }),
            { dim: !has, note: has ? '' : 'No settings' }).appendTo($list);
    }

    $content.append($('<div class="cb-menu-sep"></div>'));
    const $own = $('<div class="cb-menu-list"></div>').appendTo($content);
    makeMenuItem('fa-solid fa-gear', 'This group\'s settings', () => pick({ kind: 'group' })).appendTo($own);

    await popup.show();
    return picked;
}

async function importMemberBinding(avatar, name) {
    const target = getTarget();
    if (!target?.isGroup) return;
    const s = getSettings();
    const src = s.bindings[avatar];
    const qrNames = getCharacterQrNames(avatar);
    const snippets = (src?.cssSnippets ?? []).map(sn => ({ ...sn, id: newCssId() }));
    if (!hasSavedSettings(src, qrNames)) {
        toastr.info(`${plain(name)} has no saved settings.`, EXT_NAME);
        return;
    }

    // 이름은 카드 제작자가 정한 값이라 HTML 로 해석되면 안 된다 (.text() 로만 넣는다)
    const $msg = $('<div></div>').append(
        $('<span></span>').text(`Import ${name}'s settings (theme, connection, background, QR, CSS) into this group?`),
        '<br>',
        $('<span></span>').text("This will overwrite the group's existing settings."),
    );
    const ok = await new Popup($msg[0], POPUP_TYPE.CONFIRM, '', { okButton: 'Import', cancelButton: 'Cancel' }).show();
    if (ok !== POPUP_RESULT.AFFIRMATIVE) return;

    const prev = getCurrentBinding(target);
    s.bindings[target.key] = {
        enabled: true,
        theme: src?.theme ?? '',
        connMode: src?.connMode ?? 'preset',
        profile: src?.profile ?? '',
        preset: src?.preset ?? '',
        source: src?.source ?? '',
        model: src?.model ?? '',
        background: src?.background ?? '',
        qrSets: qrNames,
        cssSnippets: snippets,
    };
    s.enabledTargets[target.key] = true;
    saveSettings();

    if (!src?.background) releaseLockFor(prev?.background);
    releaseGroupQr((prev?.qrSets ?? []).filter(n => !qrNames.includes(n)));

    applyForCurrent(0, true);
    refreshTargetFn?.();
    await refreshUI(true);
    toastr.success(`Imported ${plain(name)}'s settings into this group.`, EXT_NAME);
}

async function openSectionPopup(section) {
    const target = getTarget();
    if (!target) return;
    await refreshUI(true, false, section);

    const box = document.querySelector(`#cb_editor > .cb-box[data-cb-section="${section}"]`);
    if (!box) return;
    const { icon, label } = sectionInfo(box);

    const ph = document.createComment('cb-placeholder');
    box.before(ph);
    const wasCollapsed = box.classList.contains('cb-collapsed');
    box.classList.remove('cb-collapsed');
    box.classList.add('cb-in-modal');

    const $content = createPopupContent([
        $('<i></i>').addClass(icon),
        $('<span></span>').text(label),
        $('<small></small>').text(target.name),
    ]);
    $content.append(box);

    try {
        const popup = createMenuPopup($content, { wide: section === 'bg' });
        const refreshWhenShown = (id, fn, tries = 8) => {
            if (isShown(document.getElementById(id))) return fn();
            if (tries > 0) setTimeout(() => refreshWhenShown(id, fn, tries - 1), 100);
        };
        requestAnimationFrame(() => {
            if (section === 'bg') refreshWhenShown('cb_bg_grid', refreshBgPanel);
            if (section === 'qr') refreshQrStatus(true);
        });
        await popup.show();
    } finally {
        ph.replaceWith(box);
        box.classList.remove('cb-in-modal');
        box.classList.toggle('cb-collapsed', wasCollapsed);
        box.querySelector('.cb-toggle')?.setAttribute('aria-expanded', String(!wasCollapsed));
    }
}

function installQuickButton() {
    const spots = [
        ['#favorite_button', 'cb_quick_button'],
        ['#group_favorite_button', 'cb_quick_button_group'],
    ];
    for (const [starSel, id] of spots) {
        if (document.getElementById(id)) continue;
        const $star = $(starSel);
        if (!$star.length) {
            console.warn(`[${EXT_NAME}] Could not find ${starSel}, so the shortcut icon was not added.`);
            continue;
        }
        const $btn = $(`<div id="${id}" class="menu_button fa-solid fa-igloo interactable" tabindex="0" title="${EXT_NAME}"></div>`);
        $btn.on('click', openQuickMenu);
        $btn.on('keydown', function (e) {
            activateOnKey(e, () => $(this).trigger('click'));
        });
        $star.after($btn);
    }
}

// ------------------------------------------------------------------
// 시작
// ------------------------------------------------------------------

let initialized = false;

export function init() {
    if (initialized) return;
    initialized = true;

    migrateOldSettings();
    buildUI();
    installQuickButton();
    hookBackgroundPanel();

    const refreshUiLater = debounce(() => refreshUI(), 800);
    eventSource.on(event_types.CHAT_CHANGED, () => {
        refreshTargetFn?.();
        applyForCurrent();
        refreshUiLater();
    });
    if (event_types.APP_READY) {
        eventSource.on(event_types.APP_READY, () => refreshTargetFn?.());
    }

    applyForCurrent();
    refreshUI();
    preloadBoundBackgrounds();
}
