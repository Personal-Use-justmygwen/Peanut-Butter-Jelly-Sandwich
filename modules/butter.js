// butter.js - Butter (PB&J Character Expressions + Expression Settings)
// 하는 일:
//   1) AI 메시지 감정·장면 자동 분류 (Local / Main API / Secondary API)
//   2) 분류된 이미지를 채팅 프사 및 스탠딩/VN 영역(#expression-holder)에 표시
//   3) 캐릭터별 이미지 폴더 선택, 하위 폴더 추가, 미리보기 및 이름변경/삭제 모달
// 설정 키: getAllSettings().butter
// 의존: settings.js, pb-shared.js

import { getContext } from '../../../../extensions.js';
import { getAllSettings, saveSettings } from './settings.js';
import {
    DIRECT_PROVIDER_OPTIONS,
    GENERATE_RAW_TIMEOUT_MS,
    addMessageHold,
    addPeanutSubfolder,
    applyChatAvatars,
    applyMessageAvatarById,
    bindWheelScroll,
    callDirectClassifierApi,
    clearMessageHolds,
    curChar,
    defaultAvatarUrl,
    discoverAllSpriteFolders,
    escapeHtml,
    fetchAllSpriteGroups,
    fetchFolderSprites,
    fetchWithTimeout,
    fillSelect,
    findBaseFolder,
    formatLabels,
    getBaseFolderCandidates,
    getCachedSpriteFolders,
    getGroupMembers,
    getJellyInlineTagLabel,
    getProviderDefaultModel,
    invalidateFolderCache,
    isCharMessage,
    isGroupChat,
    isImagePreloaded,
    isMessageHeld,
    isSlashMade,
    notifyJellyCharToggle,
    notifyJellyFoldersUpdated,
    notifyJellyRenderById,
    plainMessageText,
    preloadImage,
    registerButterBridge,
    releaseMessageHold,
    resolveMessageChar,
    restoreTabScroll,
    safeDecode,
    safeFolderName,
    saveChatSoon,
    spriteListCache,
    stripExtension,
    toZoomSafePath,
    trimSlashes,
    uniqueLabels,
    upsertFolderCacheEntry,
    withTimeout,
} from './pb-shared.js';

const KEY = 'butter';

const DEFAULT_LLM_PROMPT = 'Select the single best-matching image label for the last message (character, expression, location, time of day, or scene). Output ONLY the exact label string from the list below with no explanation, quotes, or punctuation. Available labels: {{label1}}';

const DEFAULTS = {
    useExpressionsAvatar: false,
    exprToChat: true,
    exprToStanding: false,
    adFolders: {},
    savedSubfolders: [],
    adApi: '0',
    adDirectProvider: 'makersuite',
    adDirectModel: 'gemini-2.5-flash',
    adLlmPrompts: [{ name: '', text: DEFAULT_LLM_PROMPT }],
    adLlmActive: 0,
    adFallback: '#none',
    adFallbacks: {},
    adDisabledChars: {},
    adTranslate: false,
    adAllowMultiple: true,
    adReroll: false,
    adPreReveal: true,
    adSkipSlash: false,
};

const BOOLEAN_SETTINGS = [
    'useExpressionsAvatar', 'exprToChat', 'exprToStanding',
    'adTranslate', 'adAllowMultiple', 'adReroll', 'adPreReveal', 'adSkipSlash',
];
const STRING_SETTINGS = ['adApi', 'adDirectProvider', 'adDirectModel', 'adFallback'];
const MAP_SETTINGS = ['adFolders', 'adFallbacks', 'adDisabledChars'];

const PROMPT_SETS = {
    llm: { list: 'adLlmPrompts', active: 'adLlmActive', def: DEFAULT_LLM_PROMPT, textarea: 'ad_llm_prompt', tabs: 'ad_llm_tabs' },
};

function normalizePromptSet(s, set) {
    if (!Array.isArray(s[set.list]) || !s[set.list].length) {
        s[set.list] = [{ name: '', text: set.def }];
    }
    s[set.list] = s[set.list]
        .filter(item => item && typeof item === 'object')
        .map(item => ({ name: typeof item.name === 'string' ? item.name : '', text: typeof item.text === 'string' ? item.text : '' }));
    if (!s[set.list].length) s[set.list] = [{ name: '', text: set.def }];
    if (!Number.isInteger(s[set.active]) || s[set.active] < 0 || s[set.active] >= s[set.list].length) s[set.active] = 0;
}

let normalizedSettingsRef = null;
function getSettings() {
    const pantry = getAllSettings();
    if (!pantry[KEY]) pantry[KEY] = {};
    const s = pantry[KEY];
    if (s === normalizedSettingsRef) return s;

    normalizePromptSet(s, PROMPT_SETS.llm);

    for (const key of BOOLEAN_SETTINGS) {
        if (typeof s[key] !== 'boolean') s[key] = DEFAULTS[key];
    }
    for (const key of STRING_SETTINGS) {
        if (typeof s[key] !== 'string') s[key] = DEFAULTS[key];
    }
    for (const key of MAP_SETTINGS) {
        if (!s[key] || typeof s[key] !== 'object') s[key] = {};
    }
    if (!Array.isArray(s.savedSubfolders)) s.savedSubfolders = [];

    normalizedSettingsRef = s;
    return s;
}

const isEnabled = () => !!getSettings().enabled;

/* ---------- 헬퍼 ---------- */

function spriteFileInfo(sprite) {
    const fileName = safeDecode((sprite.path || '').split('?')[0].split('/').pop() || '');
    const baseName = stripExtension(fileName) || sprite.label;
    const ext = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')) : '.png';
    return { fileName, baseName, ext };
}

function promptName(kind, i) {
    const set = PROMPT_SETS[kind];
    return (getSettings()[set.list][i]?.name || '').trim() || (i === 0 ? 'Default' : `Prompt ${i + 1}`);
}

function getActivePromptText(kind) {
    const set = PROMPT_SETS[kind];
    const s = getSettings();
    const text = s[set.list][s[set.active]]?.text;
    return (typeof text === 'string' && text.trim()) ? text : set.def;
}

function getActiveLlmPrompt() {
    return getActivePromptText('llm');
}

/* ---------- 그룹챗 / 캐릭터별 상태 헬퍼 ---------- */

let selectedGroupAvatar = null;

function isCharExprDisabled(ch) {
    if (!ch?.avatar) return false;
    return Boolean(getSettings().adDisabledChars?.[ch.avatar]);
}

function getCharFallback(ch) {
    const s = getSettings();
    if (ch?.avatar && Object.prototype.hasOwnProperty.call(s.adFallbacks || {}, ch.avatar)) {
        return String(s.adFallbacks[ch.avatar] || '#none');
    }
    return String(s.adFallback || '#none');
}

function getChatContextKey() {
    const ctx = getContext();
    if (ctx.groupId) {
        const members = getGroupMembers().map(m => m.avatar).join(',');
        return `group:${ctx.groupId}|${members}`;
    }
    const c = curChar();
    return c ? `char:${c.ch.avatar}` : null;
}

function getPanelTargetChar() {
    const c = curChar();
    if (c) return c.ch;
    if (!isGroupChat()) return null;

    const members = getGroupMembers();
    if (!members.length) {
        selectedGroupAvatar = null;
        return null;
    }
    if (selectedGroupAvatar) {
        const hit = members.find(m => m.avatar === selectedGroupAvatar);
        if (hit) return hit;
    }
    // 기본 선택: 최근 발화자 우선, 없으면 첫 번째 멤버
    const chat = getContext().chat;
    if (Array.isArray(chat)) {
        for (let i = chat.length - 1; i >= 0; i--) {
            const speaker = resolveMessageChar(chat[i]);
            if (speaker && members.some(m => m.avatar === speaker.avatar)) {
                selectedGroupAvatar = speaker.avatar;
                return speaker;
            }
        }
    }
    selectedGroupAvatar = members[0].avatar;
    return members[0];
}

/* ---------- SillyTavern 스탠딩 / VN 영역(#expression-holder) 연동 ---------- */

function ensureExpressionHolder() {
    let $holder = $('#expression-holder');
    if ($holder.length) return $holder;

    const html = `
      <div id="expression-wrapper">
        <div id="expression-holder" class="expression-holder" style="display:none;">
          <div id="expression-holderheader" class="fa-solid fa-grip drag-grabber"></div>
          <img id="expression-image" class="expression">
        </div>
      </div>`;
    $('body').append(html);
    return $('#expression-holder');
}

let exprCache = null; // { chat, len, key, idx }
function invalidateExprCache() { exprCache = null; }

function getLastExprAvatar(ch = null) {
    const ctx = getContext();
    const chat = ctx.chat;
    if (!Array.isArray(chat)) return null;
    const groupMode = isGroupChat();
    if (!groupMode && !ch) return null;

    const cacheKey = groupMode ? `group:${ctx.groupId}` : ch.avatar;
    const c = exprCache;
    if (c && c.chat === chat && c.len === chat.length && c.key === cacheKey) {
        if (c.idx < 0) return null;
        const m = chat[c.idx];
        const v = m?.extra?.expr_avatar;
        if (typeof v === 'string' && v) return v.split('?')[0];
    }
    let found = -1;
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (typeof m?.extra?.expr_avatar !== 'string' || !m.extra.expr_avatar) continue;
        if (groupMode) {
            const speaker = resolveMessageChar(m);
            if (speaker && !isCharExprDisabled(speaker)) { found = i; break; }
        } else if (isCharMessage(m, ch) && !isCharExprDisabled(ch)) {
            found = i;
            break;
        }
    }
    exprCache = { chat, len: chat.length, key: cacheKey, idx: found };
    return found < 0 ? null : chat[found].extra.expr_avatar.split('?')[0];
}

let adAppliedStanding = false;
let standingSwapToken = 0;
let desiredStandingSrc = null;
let standingObs = null;
let standingObsTarget = null;
const standingLoopGuard = { count: 0, ts: 0 };
const STANDING_MAX_RETRY = 3;
const STANDING_RETRY_RESET_MS = 10000;
let standingTrailingTimer = null;
let standingRetries = 0;
let standingLastRetryTs = 0;

function isStandingManaged() {
    const s = getSettings();
    return Boolean(isEnabled() && s.useExpressionsAvatar && s.exprToStanding && (curChar() || isGroupChat()));
}

function disconnectStandingObs() {
    clearTimeout(standingTrailingTimer);
    standingTrailingTimer = null;
    if (standingObs) {
        standingObs.disconnect();
        standingObs = null;
        standingObsTarget = null;
    }
}

function enforceStandingDom() {
    if (!isStandingManaged()) {
        disconnectStandingObs();
        return;
    }
    const holder = document.getElementById('expression-holder');
    const img = holder?.querySelector('img.expression');
    if (!holder || !img) return;

    if (!desiredStandingSrc) {
        if (holder.style.display !== 'none') $(holder).hide();
        if (img.getAttribute('src')) img.setAttribute('src', '');
        adAppliedStanding = false;
    } else {
        $('#visual-novel-wrapper').hide();
        const wrapper = document.getElementById('expression-wrapper');
        if (wrapper && wrapper.style.display === 'none') $(wrapper).show();
        if (holder.style.display === 'none') $(holder).show();
        img.classList.remove('default');
        if (img.style.opacity && img.style.opacity !== '1') $(img).stop(true, true).css('opacity', 1);
        if (img.getAttribute('src') !== desiredStandingSrc) img.setAttribute('src', desiredStandingSrc);
        adAppliedStanding = true;
    }
    standingObs?.takeRecords();
}

function ensureStandingObs() {
    if (!isStandingManaged()) {
        disconnectStandingObs();
        return;
    }
    const holder = document.getElementById('expression-holder');
    if (!holder) return;
    if (standingObs && standingObsTarget === holder) return;
    disconnectStandingObs();
    standingObsTarget = holder;
    standingObs = new MutationObserver(() => {
        const now = performance.now();
        if (now - standingLoopGuard.ts < 1000) {
            if (standingLoopGuard.count >= 15) {
                if (now - standingLastRetryTs > STANDING_RETRY_RESET_MS) standingRetries = 0;
                if (!standingTrailingTimer && standingRetries < STANDING_MAX_RETRY) {
                    standingRetries++;
                    standingLastRetryTs = now;
                    standingTrailingTimer = setTimeout(() => {
                        standingTrailingTimer = null;
                        standingLoopGuard.count = 0;
                        if (isStandingManaged()) enforceStandingDom();
                    }, 300);
                }
                return;
            }
            standingLoopGuard.count++;
        } else {
            standingLoopGuard.count = 1;
            standingLoopGuard.ts = now;
        }
        enforceStandingDom();
    });
    standingObs.observe(holder, {
        attributes: true,
        attributeFilter: ['style', 'class', 'src'],
        subtree: true,
    });
}

function hideStandingView() {
    standingSwapToken++;
    desiredStandingSrc = null;
    if (isStandingManaged()) {
        ensureStandingObs();
        enforceStandingDom();
        return;
    }
    disconnectStandingObs();
    if (!adAppliedStanding) return;
    $('#expression-image').attr('src', '');
    $('#expression-holder').hide();
    adAppliedStanding = false;
}

function updateStandingView(explicitSrc = null) {
    const s = getSettings();
    const c = curChar();
    const groupMode = isGroupChat();
    if (!isEnabled() || !s.useExpressionsAvatar || !s.exprToStanding || (!c && !groupMode)) return hideStandingView();

    const src = (explicitSrc ? explicitSrc.split('?')[0] : null) || getLastExprAvatar(c?.ch || null);
    if (!src) return hideStandingView();

    ensureExpressionHolder();
    ensureStandingObs();

    if (desiredStandingSrc === src && adAppliedStanding) {
        enforceStandingDom();
        return;
    }

    const applySrc = () => {
        desiredStandingSrc = src;
        enforceStandingDom();
    };

    if (isImagePreloaded(src)) {
        standingSwapToken++;
        applySrc();
        return;
    }

    const token = ++standingSwapToken;
    preloadImage(src).then(() => {
        if (token !== standingSwapToken || !isStandingManaged()) return;
        applySrc();
    });
}

/* ---------- 단독 감정·장면 분류 엔진 ---------- */

function stampExpressionSprite(rawSrc, targetMsgId, expectedMsg = null, expectedChat = null, expectedChar = null) {
    if (!getSettings().useExpressionsAvatar) return;
    if (!rawSrc || targetMsgId === null || targetMsgId === undefined) return;
    const ctx = getContext();
    if (expectedChat && ctx.chat !== expectedChat) return;
    const m = ctx.chat?.[targetMsgId];
    if (!m || (expectedMsg && m !== expectedMsg)) return;
    const ch = expectedChar || resolveMessageChar(m);
    if (!ch || isCharExprDisabled(ch)) return;
    const cleanSrc = toZoomSafePath(rawSrc);
    if (!cleanSrc) return;
    if (m.extra?.expr_avatar !== cleanSrc) {
        m.extra = m.extra || {};
        m.extra.expr_avatar = cleanSrc;
        invalidateExprCache();
        saveChatSoon();
    }
    applyMessageAvatarById(targetMsgId);
    updateStandingView();
}

const baseFolderByAvatar = new Map();

function getPanelWrap() {
    return document.getElementById(`pbj-${KEY}-settings`);
}

function getActiveFolderForChar(ch = null) {
    const target = ch || getPanelTargetChar();
    if (!target) return '';
    const wrap = getPanelWrap();
    const samePanel = wrap?._adTargetAvatar === target.avatar;
    return getSettings().adFolders[target.avatar]
        || (samePanel ? wrap?._adActiveFolder : '')
        || baseFolderByAvatar.get(target.avatar)
        || '';
}

const adClassifyPending = new WeakSet();
async function classifyAndStampIndependent(msgId, deferApply = false) {
    const s = getSettings();
    if (!isEnabled() || !s.useExpressionsAvatar || (!s.exprToChat && !s.exprToStanding)) return;
    const ctx = getContext();
    const targetChat = ctx.chat;
    const m = targetChat?.[msgId];
    const ch = resolveMessageChar(m);
    if (!ch || isCharExprDisabled(ch) || !m?.mes || adClassifyPending.has(m)) return;

    adClassifyPending.add(m);
    try {
        let activeFolder = getActiveFolderForChar(ch);
        if (!activeFolder) {
            activeFolder = (await findBaseFolder(ch)).baseFolder;
            if (activeFolder) baseFolderByAvatar.set(ch.avatar, activeFolder);
        }
        if (!activeFolder) return;

        const sprites = await fetchFolderSprites(activeFolder);
        if (!sprites.length) return;

        let text = plainMessageText(m);
        const availableLabels = uniqueLabels(sprites);

        const inlineTagLabel = getJellyInlineTagLabel(m.mes, availableLabels, ch);

        if (!inlineTagLabel && s.adTranslate && typeof globalThis.translate === 'function') {
            try { text = await globalThis.translate(text, 'en'); } catch { /* ignore */ }
        }
        if (!inlineTagLabel && s.adApi === '0' && text.length > 500) {
            text = text.slice(0, 250) + ' ' + text.slice(-250);
        }

        let label = '';

        if (inlineTagLabel) {
            label = inlineTagLabel;
            m.extra = m.extra || {};
            if (m.extra.expr_label !== label) { m.extra.expr_label = label; saveChatSoon(); }
        } else if (s.adApi === '0') {
            const res = await fetchWithTimeout('/api/extra/classify', {
                method: 'POST',
                headers: ctx.getRequestHeaders(),
                body: JSON.stringify({ text }),
            }, 20000);
            if (res.ok) {
                const data = await res.json();
                label = String(data?.classification?.[0]?.label || '').toLowerCase();
            }
        } else if (s.adApi === 'direct' || (s.adApi === '2' && typeof ctx.generateRaw === 'function')) {
            const labelsStr = formatLabels(availableLabels);
            const sysPrompt = getActiveLlmPrompt().replace(/\{\{(?:label1|labels)\}\}/gi, () => labelsStr);
            const rawResp = s.adApi === 'direct'
                ? String(await callDirectClassifierApi(sysPrompt, text, { provider: s.adDirectProvider, model: s.adDirectModel }) || '').toLowerCase()
                : String(await withTimeout(ctx.generateRaw({ prompt: text, systemPrompt: sysPrompt }), GENERATE_RAW_TIMEOUT_MS, 'generateRaw(classify)') || '').toLowerCase();
            const sorted = [...availableLabels].sort((a, b) => b.length - a.length);
            label = sorted.find(lb => rawResp.includes(lb.toLowerCase())) || '';
        }

        if (getContext().chat !== targetChat || targetChat[msgId] !== m) return;

        const charFallback = getCharFallback(ch);
        let matched = sprites.filter(sp => sp.label === label);
        if (!matched.length && charFallback && charFallback !== '#none' && charFallback !== '#emoji') {
            matched = sprites.filter(sp => sp.label === charFallback);
        }
        if (!matched.length) return;

        let chosen = matched[0];
        if (s.adAllowMultiple && matched.length > 1) {
            let pool = matched;
            if (s.adReroll) {
                let prevSrc = null;
                for (let i = msgId - 1; i >= 0; i--) {
                    const prevM = targetChat[i];
                    if (!prevM?.extra?.expr_avatar) continue;
                    const prevCh = resolveMessageChar(prevM);
                    if (prevCh && prevCh.avatar === ch.avatar) {
                        prevSrc = prevM.extra.expr_avatar;
                        break;
                    }
                }
                const filtered = pool.filter(sp => toZoomSafePath(sp.path) !== prevSrc);
                if (filtered.length) pool = filtered;
            }
            chosen = pool[Math.floor(Math.random() * pool.length)];
        }

        const cleanAvatarSrc = toZoomSafePath(chosen.path);
        const standingSrc = cleanAvatarSrc ? cleanAvatarSrc.split('?')[0] : null;
        await Promise.all([
            s.exprToChat ? preloadImage(cleanAvatarSrc) : null,
            s.exprToStanding ? preloadImage(standingSrc) : null,
        ]);
        if (getContext().chat !== targetChat || targetChat[msgId] !== m) return;

        const apply = () => {
            if (getContext().chat !== targetChat || targetChat[msgId] !== m) return;
            stampExpressionSprite(chosen.path, msgId, m, targetChat, ch);
            notifyJellyRenderById(msgId);
        };
        if (deferApply) return apply;
        apply();
    } catch (err) {
        console.error('[PB&J Butter] classify failed', err);
    } finally {
        adClassifyPending.delete(m);
    }
}

/* ---------- 설정 패널 헬퍼 ---------- */

let ceRefreshToken = 0;

function isSettingsPanelOpen() {
    const wrap = getPanelWrap();
    return Boolean(wrap && wrap.offsetParent !== null);
}

function setDisabled(box, off) {
    if (!box) return;
    box.classList.toggle('pbj-disabled', off);
    for (const f of box.querySelectorAll('input, textarea, select, button')) f.disabled = off;
}

function renderFolderDropdown(wrap) {
    const allSelect = wrap.querySelector('#ad_ce_all_folders');
    const searchEl = wrap.querySelector('#ad_ce_folder_input');
    if (!allSelect) return;

    const allOpts = wrap._adFolderOptions || [];
    const activeFolder = wrap._adActiveFolder || '';
    const q = String(searchEl?.value ?? '').trim().toLowerCase();
    const filtered = q
        ? allOpts.filter(([val, label]) => val.toLowerCase().includes(q) || label.toLowerCase().includes(q))
        : allOpts;

    if (!filtered.length) {
        const emptyLabel = q ? `No results for "${q}". Press Enter or the button to search subfolders.` : 'No folders available';
        fillSelect(allSelect, [['', emptyLabel]]);
        return;
    }
    fillSelect(allSelect, filtered);
    if (filtered.some(([val]) => val === activeFolder)) {
        allSelect.value = activeFolder;
    }
}

function applyCeFolderOverride(folderPath, openPreview = false) {
    const wrap = getPanelWrap();
    if (openPreview && wrap) {
        const previewWrap = wrap.querySelector('#ad_ce_preview_wrap');
        const btn = wrap.querySelector('#ad_ce_preview_btn');
        if (previewWrap && btn) {
            previewWrap.hidden = false;
            btn.classList.add('pbj-active');
            btn.setAttribute('aria-expanded', 'true');
        }
    }

    const s = getSettings();
    const ch = getPanelTargetChar();
    if (ch) {
        if (folderPath) s.adFolders[ch.avatar] = folderPath;
        else delete s.adFolders[ch.avatar];
        saveSettings();
    }
    refreshCeFolderAndFallback();
    notifyJellyFoldersUpdated();
}

function renderCePreviewGrid(wrap, sprites, activeFolder = '') {
    const grid = wrap.querySelector('#ad_ce_preview_grid');
    const btn = wrap.querySelector('#ad_ce_preview_btn');
    const searchEl = wrap.querySelector('#ad_ce_preview_search');
    if (!grid || !btn) return;
    btn.title = `View images in folder (${sprites.length})`;
    btn.setAttribute('aria-label', btn.title);

    const q = String(searchEl?.value ?? '').trim().toLowerCase();
    const filtered = q
        ? sprites.filter(s => {
            const fn = spriteFileInfo(s).fileName.toLowerCase();
            return fn.includes(q) || (s.label || '').toLowerCase().includes(q);
        })
        : sprites;

    grid.replaceChildren();
    if (!filtered.length) {
        const empty = document.createElement('small');
        empty.className = 'pbj-desc';
        empty.style.gridColumn = '1 / -1';
        empty.textContent = q
            ? `No images match "${q}".`
            : 'There are no image files directly in this folder. Please check whether they are in a subfolder.';
        grid.append(empty);
        return;
    }
    for (const s of filtered) {
        const fileName = safeDecode((s.path || '').split('?')[0].split('/').pop() || s.label);
        const cell = document.createElement('div');
        cell.className = 'pbj-bt-preview-cell';
        cell.title = `${fileName}\nClick to rename or delete`;
        const img = document.createElement('img');
        img.src = s.path;
        img.loading = 'lazy';
        const span = document.createElement('span');
        span.textContent = s.label || fileName;
        cell.append(img, span);
        cell.addEventListener('click', () => openSpriteActionModal(activeFolder, s));
        grid.append(cell);
    }
}

async function deleteSpriteFile(folderName, sprite) {
    const safeFolder = safeFolderName(folderName);
    if (!safeFolder) throw new Error('Invalid folder name.');
    const { baseName: spriteName } = spriteFileInfo(sprite);
    const r = await fetch('/api/sprites/delete', {
        method: 'POST',
        headers: getContext().getRequestHeaders(),
        body: JSON.stringify({ name: safeFolder, label: sprite.rawLabel ?? sprite.label, spriteName }),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
}

async function renameSpriteFile(folderName, sprite, newBaseName) {
    const safeFolder = safeFolderName(folderName);
    if (!safeFolder) throw new Error('Invalid folder name.');
    const { baseName: oldBaseName, ext } = spriteFileInfo(sprite);
    const cleanNew = newBaseName.trim().replace(/[\\/:*?"<>|]/g, '');
    if (!cleanNew) throw new Error('Please enter a new name.');
    if (cleanNew === oldBaseName) return false;

    if (cleanNew.toLowerCase() === oldBaseName.toLowerCase()) {
        throw new Error('Changing only letter case is not supported directly. Please rename to a different name first.');
    }

    const existing = await fetchFolderSprites(safeFolder, true);
    const newLower = cleanNew.toLowerCase();
    const conflict = existing.some((sp) => {
        const spBase = spriteFileInfo(sp).baseName || '';
        return spBase.toLowerCase() === newLower && sp.path !== sprite.path;
    });
    if (conflict) {
        throw new Error(`An image named "${cleanNew}" already exists in this folder.`);
    }

    const imgRes = await fetch(sprite.path, { cache: 'no-cache' });
    if (!imgRes.ok) throw new Error('Could not load the original image.');
    const blob = await imgRes.blob();
    const file = new File([blob], cleanNew + ext, { type: blob.type || 'image/png' });
    const newLabel = cleanNew.toLowerCase().match(/^(.+?)(?:[-.].*?)?$/)?.[1] || cleanNew.toLowerCase();

    const formData = new FormData();
    formData.append('name', safeFolder);
    formData.append('label', newLabel);
    formData.append('spriteName', cleanNew);
    formData.append('avatar', file);

    const headers = getContext().getRequestHeaders({ omitContentType: true });
    delete headers['Content-Type'];
    const upRes = await fetch('/api/sprites/upload', {
        method: 'POST',
        headers,
        body: formData,
    });
    if (!upRes.ok) throw new Error(`Upload failed (HTTP ${upRes.status})`);

    await deleteSpriteFile(safeFolder, sprite);
    return true;
}

function openSpriteActionModal(folderName, sprite) {
    document.getElementById('ad_sprite_modal')?.remove();

    const { fileName, baseName, ext } = spriteFileInfo(sprite);

    const overlay = document.createElement('div');
    overlay.id = 'ad_sprite_modal';

    const box = document.createElement('div');
    box.className = 'ad-modal-box';

    const preview = document.createElement('div');
    preview.className = 'ad-modal-preview';
    const img = document.createElement('img');
    img.src = sprite.path;
    const meta = document.createElement('div');
    meta.className = 'ad-modal-meta';
    meta.textContent = `${folderName} / ${fileName}`;
    preview.append(img, meta);

    const field = document.createElement('label');
    field.className = 'pbj-field';
    field.style.marginTop = '0';
    const fname = document.createElement('span');
    fname.className = 'pbj-field-name';
    fname.textContent = `Image name (without ${ext})`;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'text_pole';
    input.value = baseName;
    field.append(fname, input);

    const msg = document.createElement('small');
    msg.className = 'pbj-desc pbj-warn';
    msg.hidden = true;

    const actions = document.createElement('div');
    actions.className = 'ad-modal-actions';

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'menu_button ad-modal-btn';
    delBtn.textContent = 'Delete';

    const rightBtns = document.createElement('div');
    rightBtns.className = 'ad-modal-actions-right';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'menu_button ad-modal-btn';
    cancelBtn.textContent = 'Close';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'menu_button ad-modal-btn ad-modal-btn-primary';
    saveBtn.textContent = 'Rename';

    rightBtns.append(cancelBtn, saveBtn);
    actions.append(delBtn, rightBtns);
    box.append(preview, field, msg, actions);
    overlay.append(box);

    const close = () => {
        document.removeEventListener('keydown', onKey);
        overlay.remove();
    };
    const onKey = (ev) => { if (ev.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('click', (ev) => { if (ev.target === overlay) close(); });
    cancelBtn.addEventListener('click', close);

    const afterChange = () => {
        setTimeout(async () => {
            await invalidateFolderCache(folderName);
            refreshCeFolderAndFallback(false);
        }, 200);
    };

    const doRename = async () => {
        msg.hidden = true;
        saveBtn.disabled = true;
        try {
            const changed = await renameSpriteFile(folderName, sprite, input.value);
            if (changed) {
                toastr?.success?.(`Renamed to "${escapeHtml(input.value.trim() + ext)}".`);
                afterChange();
            }
            close();
        } catch (err) {
            msg.textContent = err?.message || 'Failed to rename the image.';
            msg.hidden = false;
            saveBtn.disabled = false;
        }
    };

    saveBtn.addEventListener('click', doRename);
    input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); doRename(); }
    });

    delBtn.addEventListener('click', async () => {
        if (!confirm(`Delete "${fileName}"? This cannot be undone.`)) return;
        msg.hidden = true;
        delBtn.disabled = true;
        try {
            await deleteSpriteFile(folderName, sprite);
            toastr?.success?.(`Deleted "${escapeHtml(fileName)}".`);
            afterChange();
            close();
        } catch (err) {
            msg.textContent = err?.message || 'Failed to delete the image.';
            msg.hidden = false;
            delBtn.disabled = false;
        }
    });

    document.body.append(overlay);
    input.focus();
    input.select();
}

function renderGroupMemberPicker(wrap) {
    const box = wrap.querySelector('#ad_group_member_wrap');
    const listEl = wrap.querySelector('#ad_group_member_list');
    const toggleEl = wrap.querySelector('#ad_group_char_enable');
    const toggleTitleEl = wrap.querySelector('#ad_group_char_enable_title');
    if (!box || !listEl) return;

    const groupMode = isGroupChat();
    box.hidden = !groupMode;
    if (!groupMode) return;

    const members = getGroupMembers();
    const target = getPanelTargetChar();
    const s = getSettings();

    listEl.replaceChildren();
    if (!members.length) {
        const empty = document.createElement('small');
        empty.className = 'pbj-desc';
        empty.textContent = 'No members in this group chat.';
        listEl.append(empty);
        if (toggleEl) toggleEl.disabled = true;
        if (toggleTitleEl) toggleTitleEl.textContent = 'Enable expressions for this character';
        return;
    }

    for (const ch of members) {
        const active = target && ch.avatar === target.avatar;
        const disabled = isCharExprDisabled(ch);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pbj-bt-member-chip';
        if (active) btn.classList.add('pbj-bt-member-active');
        if (disabled) btn.classList.add('pbj-bt-member-off');
        const folderHint = s.adFolders[ch.avatar] ? ` (${s.adFolders[ch.avatar]})` : '';
        btn.title = `${ch.name}${folderHint}${disabled ? ' [Off]' : ''}`;

        const img = document.createElement('img');
        img.src = defaultAvatarUrl(ch);
        img.alt = ch.name;
        img.loading = 'lazy';

        const nameSpan = document.createElement('span');
        nameSpan.textContent = ch.name;

        btn.append(img, nameSpan);
        if (disabled) {
            const offIcon = document.createElement('i');
            offIcon.className = 'fa-solid fa-eye-slash pbj-bt-member-off-icon';
            btn.append(offIcon);
        }
        btn.addEventListener('click', () => {
            if (selectedGroupAvatar === ch.avatar) return;
            selectedGroupAvatar = ch.avatar;
            refreshCeFolderAndFallback();
        });
        listEl.append(btn);
    }

    if (toggleEl) {
        toggleEl.disabled = !target;
        toggleEl.checked = target ? !isCharExprDisabled(target) : true;
    }
    if (toggleTitleEl) {
        toggleTitleEl.textContent = target
            ? `Enable expressions for ${target.name}`
            : 'Enable expressions for this character';
    }
}

async function refreshCeFolderAndFallback(forceScan = false) {
    const wrap = getPanelWrap();
    if (!wrap) return;
    const s = getSettings();
    if (!forceScan && !s.useExpressionsAvatar && !isSettingsPanelOpen()) return;

    const token = ++ceRefreshToken;
    renderGroupMemberPicker(wrap);

    const ch = getPanelTargetChar();
    const statusEl = wrap.querySelector('#ad_ce_folder_status');
    const upBtn = wrap.querySelector('#ad_ce_folder_up');
    const inputEl = wrap.querySelector('#ad_ce_folder_input');
    const fallbackEl = wrap.querySelector('#ad_ce_fallback');
    const curFallbackVal = getCharFallback(ch);

    if (!ch) {
        upBtn.hidden = true;
        const msg = isGroupChat()
            ? 'Add members to this group chat to configure their expression folders.'
            : 'Open a character or group chat to load folders and images.';
        statusEl.textContent = msg;
        wrap._adFolderOptions = [['', isGroupChat() ? 'No group members found' : 'Please open a chat first']];
        wrap._adSprites = [];
        wrap._adActiveFolder = '';
        wrap._adTargetAvatar = null;
        renderFolderDropdown(wrap);
        renderCePreviewGrid(wrap, [], '');
        const opts = [['#none', '[ None ]']];
        if (curFallbackVal && curFallbackVal !== '#none' && curFallbackVal !== '#emoji') {
            opts.push([curFallbackVal, curFallbackVal]);
        }
        fillSelect(fallbackEl, opts, curFallbackVal);
        return;
    }

    const [{ baseFolder, groups }, allFolders] = await Promise.all([
        fetchAllSpriteGroups(ch),
        (forceScan || isSettingsPanelOpen()) ? discoverAllSpriteFolders(forceScan) : getCachedSpriteFolders(),
    ]);
    if (token !== ceRefreshToken) return;

    const activeFolder = s.adFolders[ch.avatar] || baseFolder;
    const activeSprites = await fetchFolderSprites(activeFolder);
    if (token !== ceRefreshToken) return;

    const charPrefix = isGroupChat() ? `[${ch.name}] ` : '';
    statusEl.textContent = `${charPrefix}Current folder: ${activeFolder || '(none)'} (${activeSprites.length})`;
    upBtn.hidden = !activeFolder.includes('/');
    const parentRoot = activeFolder.includes('/') ? activeFolder.split('/')[0] : activeFolder;
    inputEl.placeholder = `Enter a subfolder name inside ${parentRoot} (e.g. dress)`;

    const folderOptions = [];
    const optSeen = new Set();
    const pushOpt = (val, label) => {
        if (!val || optSeen.has(val)) return;
        optSeen.add(val);
        folderOptions.push([val, label]);
    };

    for (const f of allFolders) {
        const prefix = f.folder.includes('/') ? '↳ ' : '📁 ';
        const tag = f.folder === baseFolder ? ` (${isGroupChat() ? ch.name : 'current character'})` : '';
        pushOpt(f.folder, `${prefix}${f.folder} (${f.count})${tag}`);
    }
    for (const g of groups) {
        const prefix = g.folder.includes('/') ? '↳ ' : '📁 ';
        pushOpt(g.folder, `${prefix}${g.folder} (${g.sprites.length})`);
    }
    if (activeFolder && !optSeen.has(activeFolder)) {
        pushOpt(activeFolder, `📁 ${activeFolder} (${activeSprites.length})`);
    }

    wrap._adTargetAvatar = ch.avatar;
    wrap._adFolderOptions = folderOptions;
    wrap._adActiveFolder = activeFolder;
    renderFolderDropdown(wrap);

    wrap._adSprites = activeSprites;
    renderCePreviewGrid(wrap, activeSprites, activeFolder);

    const labels = uniqueLabels(activeSprites).sort((a, b) => a.localeCompare(b));
    const opts = [['#none', '[ None ]'], ...labels.map(lb => [lb, lb])];
    if (curFallbackVal && curFallbackVal !== '#none' && curFallbackVal !== '#emoji' && !labels.includes(curFallbackVal)) {
        opts.push([curFallbackVal, `${curFallbackVal} (not in current folder)`]);
    }
    fillSelect(fallbackEl, opts, curFallbackVal);
}

function disableBuiltinExpressions() {
    const $api = $('#expression_api');
    if ($api.length && String($api.val()) !== '99') {
        $api.val('99').trigger('change');
    }
}

function syncApiVisibility(wrap) {
    const api = String(getSettings().adApi ?? '0');
    const localNoteBtn = wrap.querySelector('#ad_ce_local_note_btn');
    const localNote = wrap.querySelector('#ad_ce_local_note');
    if (localNoteBtn) localNoteBtn.hidden = api !== '0';
    if (localNote && api !== '0') {
        localNote.hidden = true;
        localNoteBtn?.setAttribute('aria-expanded', 'false');
        localNoteBtn?.classList.remove('pbj-active');
    }
    const directSub = wrap.querySelector('#ad_direct_api_sub');
    if (directSub) directSub.hidden = api !== 'direct';
    const promptEditor = wrap.querySelector('#ad_llm_prompt_editor');
    if (promptEditor) promptEditor.hidden = !(api === '2' || api === 'direct');
}

function populateDirectProviders(wrap, selectId = 'ad_direct_provider', savedKey = 'adDirectProvider') {
    const provEl = wrap.querySelector('#' + selectId);
    if (!provEl) return;
    const stSelect = document.getElementById('chat_completion_source');
    const saved = getSettings()[savedKey] || 'makersuite';

    if (stSelect && stSelect.options.length) {
        fillSelect(provEl, [...stSelect.options].map(opt => [opt.value, opt.textContent]));
    }
    if ([...provEl.options].some(o => o.value === saved)) {
        provEl.value = saved;
    }
}

/* ---------- 프롬프트 탭 ---------- */

function promptLoadToTextarea(wrap, kind) {
    const set = PROMPT_SETS[kind];
    const s = getSettings();
    const el = wrap.querySelector('#' + set.textarea);
    if (el) el.value = s[set.list][s[set.active]]?.text ?? '';
}

function promptSwitch(wrap, kind, n) {
    const set = PROMPT_SETS[kind];
    const s = getSettings();
    if (n === s[set.active] || !s[set.list][n]) return;
    s[set.active] = n;
    promptLoadToTextarea(wrap, kind);
    saveSettings();
    renderPromptTabs(wrap, kind);
}

function promptAdd(wrap, kind) {
    const set = PROMPT_SETS[kind];
    const s = getSettings();
    const cur = s[set.list][s[set.active]]?.text || set.def;
    s[set.list].push({ name: '', text: cur });
    s[set.active] = s[set.list].length - 1;
    promptLoadToTextarea(wrap, kind);
    saveSettings();
    renderPromptTabs(wrap, kind, true);
}

function promptDelete(wrap, kind) {
    const set = PROMPT_SETS[kind];
    const s = getSettings();
    if (s[set.list].length <= 1) return;
    if (!confirm(`"${promptName(kind, s[set.active])}" 을(를) 삭제할까요?`)) return;
    s[set.list].splice(s[set.active], 1);
    s[set.active] = Math.max(0, s[set.active] - 1);
    promptLoadToTextarea(wrap, kind);
    saveSettings();
    renderPromptTabs(wrap, kind);
}

function renderPromptTabs(wrap, kind, scrollToEnd = false) {
    const set = PROMPT_SETS[kind];
    const host = wrap.querySelector('#' + set.tabs);
    if (!host) return;
    if (host.contains(document.activeElement) && document.activeElement?.tagName === 'INPUT') return;

    const s = getSettings();
    const list = s[set.list];
    const prevScroll = host.querySelector('.alterdesc-scroller')?.scrollLeft || 0;
    host.replaceChildren();

    const $row = $('<div class="ad-llm-row"></div>');
    const $tabs = $('<div class="alterdesc-tabs"><div class="alterdesc-scroller"></div></div>');
    const $sc = $tabs.find('.alterdesc-scroller');

    list.forEach((_, i) => {
        const $b = $('<div class="alterdesc-dot"></div>').text(String(i + 1)).attr('title', promptName(kind, i));
        if (i === s[set.active]) $b.addClass('alterdesc-active');
        $b.on('click', (e) => { e.preventDefault(); e.stopPropagation(); promptSwitch(wrap, kind, i); });
        $sc.append($b);
    });
    bindWheelScroll($sc);

    const $add = $('<div class="alterdesc-dot alterdesc-add"><i class="fa-solid fa-plus"></i></div>')
        .attr('title', '프롬프트 추가 (현재 프롬프트 복사)');
    $add.on('click', (e) => { e.preventDefault(); e.stopPropagation(); promptAdd(wrap, kind); });
    $tabs.append($add);
    $row.append($tabs);

    const $info = $('<span class="alterdesc-info"></span>');
    $info.append($('<span class="alterdesc-name"></span>').text(promptName(kind, s[set.active])));
    const $pen = $('<i class="fa-solid fa-pencil alterdesc-edit" title="이름 변경"></i>');
    $pen.on('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const idx = s[set.active];
        const $inp = $('<input type="text" class="text_pole alterdesc-name-input" maxlength="40">')
            .val(list[idx]?.name || '')
            .attr('placeholder', idx === 0 ? 'Default' : `Prompt ${idx + 1}`);
        let done = false;
        const commit = (save) => {
            if (done) return;
            done = true;
            if (save && list[idx]) {
                list[idx].name = String($inp.val() ?? '').trim();
                saveSettings();
            }
            $inp.trigger('blur');
            renderPromptTabs(wrap, kind);
        };
        $inp.on('keydown', (ev) => {
            if (ev.key === 'Enter') { ev.preventDefault(); commit(true); }
            else if (ev.key === 'Escape') { commit(false); }
        }).on('blur', () => commit(true));
        $info.empty().append($inp);
        $inp.trigger('focus').trigger('select');
    });
    $info.append($pen);
    $row.append($info);

    if (list.length > 1) {
        const $del = $('<div class="alterdesc-dot alterdesc-del" title="이 프롬프트 삭제"><i class="fa-solid fa-trash-can"></i></div>');
        $del.on('click', (e) => { e.preventDefault(); e.stopPropagation(); promptDelete(wrap, kind); });
        $row.append($del);
    }

    $(host).append($row);

    requestAnimationFrame(() => restoreTabScroll(host.querySelector('.alterdesc-scroller'), prevScroll, scrollToEnd));
}

function syncCeControls() {
    const wrap = getPanelWrap();
    if (!wrap) return;
    const s = getSettings();

    wrap.querySelector('#ad_ce_api').value = String(s.adApi ?? '0');
    syncApiVisibility(wrap);
    populateDirectProviders(wrap);
    const modelEl = wrap.querySelector('#ad_direct_model');
    if (modelEl && document.activeElement !== modelEl) modelEl.value = s.adDirectModel || '';

    const promptEl = wrap.querySelector('#ad_llm_prompt');
    if (promptEl && document.activeElement !== promptEl) {
        promptEl.value = s.adLlmPrompts[s.adLlmActive]?.text ?? '';
    }
    renderPromptTabs(wrap, 'llm');

    const fbEl = wrap.querySelector('#ad_ce_fallback');
    const curFallback = getCharFallback(getPanelTargetChar());
    if ([...fbEl.options].some(o => o.value === curFallback)) fbEl.value = curFallback;

    wrap.querySelector('#ad_ce_translate').checked = Boolean(s.adTranslate);
    wrap.querySelector('#ad_ce_multiple').checked = Boolean(s.adAllowMultiple);
    wrap.querySelector('#ad_ce_reroll').checked = Boolean(s.adReroll);
    wrap.querySelector('#ad_ce_prereveal').checked = Boolean(s.adPreReveal);
    wrap.querySelector('#ad_ce_skipslash').checked = Boolean(s.adSkipSlash);
}

/* ---------- 설정 패널 UI (#pbj-panel-butter) ---------- */

const BOXES_HTML = `
  <!-- 박스 1: 감정·장면 자동 이미지 -->
  <fieldset class="pbj-box pbj-collapsible">
    <legend class="pbj-toggle" tabindex="0" role="button" aria-expanded="true">
      <i class="fa-solid fa-face-smile"></i>PB&amp;J Character Expressions<i class="fa-solid fa-chevron-right pbj-chevron"></i>
    </legend>

    <div class="pbj-item">
      <div class="pbj-opt pbj-opt-row">
        <label class="pbj-opt-main" for="ad_use_expr">
          <span class="pbj-opt-title">PB&amp;J Character Expressions</span>
        </label>
        <span class="pbj-head-btns">
          <button type="button" class="pbj-reset pbj-edit-btn" id="ad_use_expr_info_btn"
                  title="Show details" aria-label="Show details" aria-expanded="false">
            <i class="fa-solid fa-circle-info"></i>
          </button>
          <label class="pbj-switch" for="ad_use_expr">
            <input type="checkbox" id="ad_use_expr"><span class="pbj-slider"></span>
          </label>
        </span>
      </div>
      <small class="pbj-desc" id="ad_use_expr_info" hidden>Replaces the built-in Character Expressions extension (its Classifier API is switched to [ None ]) with this extension’s classifier. Each time an AI message arrives, it classifies the emotion or scene and picks a matching image from the selected folder.</small>

      <div class="pbj-modes" id="ad_expr_sub" style="padding-left:0;">
        <div class="pbj-opt pbj-opt-row">
          <label class="pbj-opt-main" for="ad_expr_chat">
            <span class="pbj-opt-title">Apply to chat avatar</span>
          </label>
          <span class="pbj-head-btns">
            <button type="button" class="pbj-reset pbj-edit-btn" id="ad_expr_chat_info_btn"
                    title="Show details" aria-label="Show details" aria-expanded="false">
              <i class="fa-solid fa-circle-info"></i>
            </button>
            <label class="pbj-switch" for="ad_expr_chat">
              <input type="checkbox" id="ad_expr_chat"><span class="pbj-slider"></span>
            </label>
          </span>
        </div>
        <small class="pbj-desc" id="ad_expr_chat_info" hidden>The selected image is used as the avatar for that chat message. Earlier messages keep the image they had at the time.</small>

        <div class="pbj-modes" style="margin-top:calc(var(--pbj-sp) * 2); padding-left:0;">
          <div class="pbj-opt pbj-opt-row">
            <label class="pbj-opt-main" for="ad_expr_standing">
              <span class="pbj-opt-title">Show in standing / VN mode</span>
            </label>
            <span class="pbj-head-btns">
              <button type="button" class="pbj-reset pbj-edit-btn" id="ad_expr_standing_info_btn"
                      title="Show details" aria-label="Show details" aria-expanded="false">
                <i class="fa-solid fa-circle-info"></i>
              </button>
              <label class="pbj-switch" for="ad_expr_standing">
                <input type="checkbox" id="ad_expr_standing"><span class="pbj-slider"></span>
              </label>
            </span>
          </div>
          <small class="pbj-desc" id="ad_expr_standing_info" hidden>Displays the selected image directly in SillyTavern’s standing / VN area (#expression-holder). Works together with your UI theme’s Visual Novel Mode.</small>
        </div>
      </div>
    </div>

    <div class="pbj-item" id="ad_ce_controls">
      <div class="pbj-field pbj-bt-group-box" id="ad_group_member_wrap" hidden>
        <div class="pbj-field-head">
          <span class="pbj-field-name"><i class="fa-solid fa-users" style="margin-right:4px;"></i>Group Member</span>
        </div>
        <small class="pbj-desc">Select a member to choose their expression folder and fallback.</small>
        <div class="pbj-bt-member-list" id="ad_group_member_list"></div>
        <div class="pbj-opt pbj-opt-row pbj-bt-member-toggle">
          <label class="pbj-opt-main" for="ad_group_char_enable">
            <span class="pbj-opt-title" id="ad_group_char_enable_title">Enable expressions for this character</span>
          </label>
          <label class="pbj-switch" for="ad_group_char_enable">
            <input type="checkbox" id="ad_group_char_enable" checked><span class="pbj-slider"></span>
          </label>
        </div>
      </div>

      <div class="pbj-field">
        <div class="pbj-field-head">
          <span class="pbj-field-name">Image Folder</span>
          <span class="pbj-head-btns">
            <button type="button" class="pbj-reset pbj-edit-btn" id="ad_ce_folder_info_btn"
                    title="Show details" aria-label="Show details" aria-expanded="false">
              <i class="fa-solid fa-circle-info"></i>
            </button>
            <button type="button" class="pbj-reset pbj-edit-btn" id="ad_ce_preview_btn"
                    title="Preview images in folder" aria-label="Preview images in folder" aria-expanded="false">
              <i class="fa-solid fa-images"></i>
            </button>
            <button type="button" class="pbj-reset" id="ad_ce_refresh"
                    title="Refresh folders and images" aria-label="Refresh">
              <i class="fa-solid fa-arrows-rotate"></i>
            </button>
          </span>
        </div>
        <small class="pbj-desc" id="ad_ce_folder_info" hidden style="margin-bottom:4px;">Images in this folder are passed as <code>{{label1}}</code>.</small>
        <div class="pbj-field-head" style="margin-bottom:4px;">
          <small class="pbj-desc" id="ad_ce_folder_status"></small>
          <button type="button" id="ad_ce_folder_up" class="pbj-bt-btn" hidden title="Go to parent folder">↑ Parent folder</button>
        </div>
        <select id="ad_ce_all_folders" class="text_pole" title="Select a character or subfolder"></select>
        <div class="pbj-bt-input-row">
          <input type="text" id="ad_ce_folder_input" class="text_pole" placeholder="Enter subfolder name (e.g. dress)">
          <button type="button" id="ad_ce_folder_apply" class="pbj-bt-btn">Add subfolder</button>
        </div>
        <small class="pbj-desc">If needed, enter a subfolder name inside the selected main folder to find it and add it to the list.</small>
        <small class="pbj-desc pbj-warn" id="ad_ce_folder_msg" hidden></small>
        <div class="pbj-bt-preview-wrap" id="ad_ce_preview_wrap" hidden>
          <input type="search" id="ad_ce_preview_search" class="text_pole pbj-bt-preview-search" placeholder="Search image name">
          <div class="pbj-bt-preview-grid" id="ad_ce_preview_grid"></div>
        </div>
      </div>

      <div class="pbj-field">
        <div class="pbj-field-head">
          <label class="pbj-field-name" for="ad_ce_api">Classifier API</label>
          <button type="button" class="pbj-reset pbj-edit-btn" id="ad_ce_local_note_btn"
                  title="Show details" aria-label="Show details" aria-expanded="false" hidden>
            <i class="fa-solid fa-circle-info"></i>
          </button>
        </div>
        <select id="ad_ce_api" class="text_pole">
          <option value="99">[ None ]</option>
          <option value="0">Local</option>
          <option value="2">Main API</option>
          <option value="direct">Secondary API</option>
        </select>
      </div>
      <small class="pbj-desc" id="ad_ce_local_note" hidden>The Local model only classifies the default 28 English emotions, so custom or location images are not recognized. To use custom images, please choose Main API or Secondary API.</small>

      <div class="pbj-modes" id="ad_direct_api_sub" style="padding-left:0;" hidden>
        <label class="pbj-field" for="ad_direct_provider">
          <span class="pbj-field-name">Provider</span>
          <select id="ad_direct_provider" class="text_pole">
            ${DIRECT_PROVIDER_OPTIONS}
          </select>
        </label>
        <div class="pbj-field">
          <div class="pbj-field-head">
            <label class="pbj-field-name" for="ad_direct_model">Model</label>
            <button type="button" class="pbj-reset pbj-edit-btn" id="ad_direct_model_info_btn"
                    title="Show details" aria-label="Show details" aria-expanded="false">
              <i class="fa-solid fa-circle-info"></i>
            </button>
          </div>
          <input type="text" id="ad_direct_model" class="text_pole" placeholder="e.g. gemini-2.5-flash, gpt-4o-mini">
        </div>
        <small class="pbj-desc" id="ad_direct_model_info" hidden>Uses the API key already saved in SillyTavern for this provider. This lets you classify quickly with a model separate from your main chat model.</small>
      </div>

      <div class="pbj-bt-tpl-editor" id="ad_llm_prompt_editor" hidden>
        <div class="pbj-head pbj-head-row">
          <span>LLM Prompt</span>
          <span class="pbj-head-btns">
            <button type="button" class="pbj-reset pbj-edit-btn" id="ad_llm_prompt_info_btn"
                    title="Show details" aria-label="Show details" aria-expanded="false">
              <i class="fa-solid fa-circle-info"></i>
            </button>
            <button type="button" class="pbj-reset" id="ad_llm_prompt_reset" title="Reset this prompt to default" aria-label="Reset to default">
              <i class="fa-solid fa-rotate-left"></i>
            </button>
          </span>
        </div>
        <small class="pbj-desc" id="ad_llm_prompt_info" hidden>The instruction sent to the LLM (Main API / Secondary API only) every time an AI message arrives. The LLM reads that message and answers with one image label from your folder, and the matching image becomes the avatar. Only labels with images in the current folder are passed to <code>{{label1}}</code>. You can keep several prompts and switch between them with the number tabs; only the selected one is used.</small>
        <div id="ad_llm_tabs"></div>
        <textarea id="ad_llm_prompt" class="text_pole" rows="3"></textarea>
        <small class="pbj-desc pbj-bt-vars">Available variable: <code>{{label1}}</code></small>
      </div>

      <div class="pbj-field">
        <div class="pbj-field-head">
          <label class="pbj-field-name" for="ad_ce_fallback">Default / Fallback Expression</label>
          <button type="button" class="pbj-reset" id="ad_ce_fb_refresh"
                  title="Refresh available expressions" aria-label="Refresh">
            <i class="fa-solid fa-arrows-rotate"></i>
          </button>
        </div>
        <select id="ad_ce_fallback" class="text_pole"></select>
      </div>
      <small class="pbj-desc">Only expressions that have an image in the current folder are shown.</small>
    </div>

    <small class="pbj-desc pbj-hint">Click to expand: avatar &amp; standing expressions, image folder, classifier API, fallback.</small>
  </fieldset>

  <!-- 박스 2: 감정표현 세부 설정 (접이식 · 컴팩트) -->
  <fieldset class="pbj-box pbj-collapsible pbj-collapsed pbj-compact" id="ad_ce_adv_box">
    <legend class="pbj-toggle" tabindex="0" role="button" aria-expanded="false">
      <i class="fa-solid fa-sliders"></i>Expression Settings<i class="fa-solid fa-chevron-right pbj-chevron"></i>
    </legend>
    <small class="pbj-desc pbj-intro" id="ad_ce_adv_intro" style="margin-bottom:calc(var(--pbj-sp) * 2);">Note: These settings apply only to this extension’s emotion and scene classification.</small>

    <div class="pbj-item">
      <label class="pbj-opt" for="ad_ce_translate">
        <span class="pbj-opt-title">Translate text to English before classification</span>
        <span class="pbj-switch"><input type="checkbox" id="ad_ce_translate"><span class="pbj-slider"></span></span>
      </label>
      <small class="pbj-desc">Translates the message into English before classifying its emotion.</small>
    </div>

    <div class="pbj-item">
      <label class="pbj-opt" for="ad_ce_multiple">
        <span class="pbj-opt-title">Allow multiple sprites per expression</span>
        <span class="pbj-switch"><input type="checkbox" id="ad_ce_multiple"><span class="pbj-slider"></span></span>
      </label>
      <small class="pbj-desc">If an emotion has several images, one is picked at random.</small>
    </div>

    <div class="pbj-item">
      <label class="pbj-opt" for="ad_ce_reroll">
        <span class="pbj-opt-title">Re-roll if same sprite is used again</span>
        <span class="pbj-switch"><input type="checkbox" id="ad_ce_reroll"><span class="pbj-slider"></span></span>
      </label>
      <small class="pbj-desc">When the same emotion repeats, an image different from the previous one is preferred.</small>
    </div>

    <div class="pbj-item">
      <label class="pbj-opt" for="ad_ce_prereveal">
        <span class="pbj-opt-title">Instant reveal with expressions (No-streaming)</span>
        <span class="pbj-switch"><input type="checkbox" id="ad_ce_prereveal"><span class="pbj-slider"></span></span>
      </label>
      <small class="pbj-desc">When streaming is off, holds the message appearance until emotion &amp; inline images are fully loaded, showing the finished message with low flicker.</small>
    </div>

    <div class="pbj-item">
      <label class="pbj-opt" for="ad_ce_skipslash">
        <span class="pbj-opt-title">Skip slash-command messages</span>
        <span class="pbj-switch"><input type="checkbox" id="ad_ce_skipslash"><span class="pbj-slider"></span></span>
      </label>
      <small class="pbj-desc">Newly created messages from slash commands (/sendas, /comment, /sys, etc.) are not sent for emotion or inline classification. Existing messages are not affected.</small>
    </div>

    <small class="pbj-desc pbj-hint">Click to expand: expression filter, English translation, multiple sprites, re-roll, instant reveal, skip slash-command messages.</small>
  </fieldset>
`;

function bindPanel(wrap) {
    const byId = (id) => wrap.querySelector(`#${id}`);
    const settings = getSettings();

    const sync = () => {
        const s = getSettings();
        setDisabled(byId('ad_expr_sub'), !s.useExpressionsAvatar);
    };

    const bindReveal = (btnId, targetId, focusId = null) => {
        const btn = byId(btnId);
        const target = byId(targetId);
        if (!btn || !target) return;
        btn.addEventListener('click', () => {
            const open = target.hidden;
            target.hidden = !open;
            btn.setAttribute('aria-expanded', String(open));
            btn.classList.toggle('pbj-active', open);
            if (open && focusId) byId(focusId)?.focus();
        });
    };

    const bindToggle = (id, key, after) => {
        const el = byId(id);
        if (!el) return;
        el.checked = Boolean(settings[key]);
        el.addEventListener('change', () => {
            getSettings()[key] = el.checked;
            saveSettings();
            sync();
            after?.();
        });
    };

    // 접이식 박스
    for (const box of wrap.querySelectorAll('.pbj-collapsible')) {
        const head = box.querySelector('.pbj-toggle');
        const toggle = () => {
            const collapsed = box.classList.toggle('pbj-collapsed');
            head.setAttribute('aria-expanded', String(!collapsed));
        };
        head.addEventListener('click', toggle);
        head.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            toggle();
        });
        box.querySelector('.pbj-hint')?.addEventListener('click', toggle);
    }

    // PB&J 서랍이나 Butter 탭을 열 때 지연된 폴더 스캔 실행
    const triggerLazyScan = () => {
        setTimeout(() => {
            if (isSettingsPanelOpen()) refreshCeFolderAndFallback();
        }, 50);
    };
    document.querySelector(`.pbj-tab[data-pbj-tab="${KEY}"]`)?.addEventListener('click', triggerLazyScan);
    wrap.closest('.inline-drawer')?.querySelector('.inline-drawer-toggle')?.addEventListener('click', triggerLazyScan);

    // ══ 박스 1: 감정·장면 이미지 ══
    bindToggle('ad_use_expr', 'useExpressionsAvatar', () => {
        if (getSettings().useExpressionsAvatar) {
            disableBuiltinExpressions();
            refreshCeFolderAndFallback();
        }
        applyChatAvatars();
        updateStandingView();
    });
    bindReveal('ad_use_expr_info_btn', 'ad_use_expr_info');

    bindToggle('ad_expr_chat', 'exprToChat', () => applyChatAvatars());
    bindReveal('ad_expr_chat_info_btn', 'ad_expr_chat_info');

    bindToggle('ad_expr_standing', 'exprToStanding', () => {
        if (getSettings().exprToStanding) disableBuiltinExpressions();
        updateStandingView();
    });
    bindReveal('ad_expr_standing_info_btn', 'ad_expr_standing_info');

    // 이미지 폴더
    bindReveal('ad_ce_preview_btn', 'ad_ce_preview_wrap');
    bindReveal('ad_ce_folder_info_btn', 'ad_ce_folder_info');
    const onRefresh = () => {
        syncCeControls();
        refreshCeFolderAndFallback(true);
    };
    byId('ad_ce_refresh').addEventListener('click', onRefresh);

    byId('ad_group_char_enable')?.addEventListener('change', (e) => {
        const ch = getPanelTargetChar();
        if (!ch) return;
        const st = getSettings();
        if (e.target.checked) delete st.adDisabledChars[ch.avatar];
        else st.adDisabledChars[ch.avatar] = true;
        saveSettings();
        invalidateExprCache();
        renderGroupMemberPicker(wrap);
        applyChatAvatars();
        updateStandingView();
        notifyJellyCharToggle();
    });

    byId('ad_ce_folder_up').addEventListener('click', () => {
        const cur = wrap._adActiveFolder || '';
        if (!cur.includes('/')) return;
        const parent = cur.split('/')[0];
        const ch = getPanelTargetChar();
        const base = ch ? getBaseFolderCandidates(ch).roots[0] : '';
        applyCeFolderOverride(parent === base ? '' : parent, true);
    });

    byId('ad_ce_all_folders').addEventListener('change', (e) => {
        const val = String(e.target.value || '');
        if (!val) return;
        const ch = getPanelTargetChar();
        const base = ch ? getBaseFolderCandidates(ch).roots[0] : '';
        applyCeFolderOverride(val === base ? '' : val, true);
    });

    const handleCeFolderApply = async () => {
        const ch = getPanelTargetChar();
        const msg = byId('ad_ce_folder_msg');
        msg.hidden = true;
        if (!ch) {
            msg.textContent = isGroupChat()
                ? 'Please select a group member first.'
                : 'Please open a character or group chat first.';
            msg.hidden = false;
            return;
        }
        const input = byId('ad_ce_folder_input');
        const entries = String(input.value ?? '')
            .split(',')
            .map(s => trimSlashes(s.trim()))
            .filter(Boolean);
        if (!entries.length) {
            applyCeFolderOverride('', true);
            return;
        }

        const { baseFolder } = await fetchAllSpriteGroups(ch);
        const curRoot = (wrap._adActiveFolder || baseFolder || '').split('/')[0];
        const foundTargets = [];
        const notFound = [];

        for (const raw of entries) {
            const target = raw.includes('/') ? raw : `${curRoot}/${raw}`;
            const found = await fetchFolderSprites(target);
            if (found.length) {
                foundTargets.push(target);
                const saveKey = target.startsWith(`${baseFolder}/`) ? target.slice(baseFolder.length + 1) : target;
                addPeanutSubfolder(saveKey);
                const gs = getSettings();
                if (!gs.savedSubfolders.includes(target)) gs.savedSubfolders.push(target);
            } else {
                notFound.push(target);
            }
        }

        if (foundTargets.length) {
            saveSettings();
            for (const target of foundTargets) {
                const cached = spriteListCache.get(safeFolderName(target));
                if (cached) upsertFolderCacheEntry(target, cached.length);
            }
            input.value = '';
            applyCeFolderOverride(foundTargets[foundTargets.length - 1], true);
        }
        if (notFound.length) {
            msg.textContent = `Could not find images in "${notFound.join('", "')}".`;
            msg.hidden = false;
        }
    };

    byId('ad_ce_folder_apply').addEventListener('click', handleCeFolderApply);
    byId('ad_ce_folder_input').addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); handleCeFolderApply(); }
    });

    let previewSearchTimer = null;
    byId('ad_ce_preview_search').addEventListener('input', () => {
        clearTimeout(previewSearchTimer);
        previewSearchTimer = setTimeout(() => {
            renderCePreviewGrid(wrap, wrap._adSprites || [], wrap._adActiveFolder || '');
        }, 150);
    });

    // Classifier API
    bindReveal('ad_ce_local_note_btn', 'ad_ce_local_note');
    byId('ad_ce_api').addEventListener('change', (e) => {
        getSettings().adApi = String(e.target.value);
        syncApiVisibility(wrap);
        saveSettings();
    });

    const bindDirectApi = (providerId, modelId, providerKey, modelKey) => {
        byId(providerId).addEventListener('change', (e) => {
            const prov = String(e.target.value);
            const s = getSettings();
            s[providerKey] = prov;
            const fallbackModel = getProviderDefaultModel(prov);
            if (fallbackModel) {
                s[modelKey] = fallbackModel;
                byId(modelId).value = fallbackModel;
            }
            saveSettings();
        });
        byId(modelId).addEventListener('input', (e) => {
            getSettings()[modelKey] = String(e.target.value ?? '').trim();
            saveSettings();
        });
    };
    bindDirectApi('ad_direct_provider', 'ad_direct_model', 'adDirectProvider', 'adDirectModel');
    bindReveal('ad_direct_model_info_btn', 'ad_direct_model_info');

    const bindPromptSet = (kind, resetId, after) => {
        const set = PROMPT_SETS[kind];
        const area = byId(set.textarea);
        promptLoadToTextarea(wrap, kind);
        renderPromptTabs(wrap, kind);
        area.addEventListener('input', (e) => {
            const st = getSettings();
            if (st[set.list][st[set.active]]) st[set.list][st[set.active]].text = String(e.target.value ?? '');
            saveSettings();
            after?.();
        });
        byId(resetId).addEventListener('click', () => {
            const st = getSettings();
            if (st[set.list][st[set.active]]) st[set.list][st[set.active]].text = set.def;
            promptLoadToTextarea(wrap, kind);
            saveSettings();
            after?.();
        });
    };
    bindReveal('ad_llm_prompt_info_btn', 'ad_llm_prompt_info');
    bindPromptSet('llm', 'ad_llm_prompt_reset');

    // Default / Fallback Expression
    byId('ad_ce_fallback').addEventListener('change', (e) => {
        const val = String(e.target.value);
        const st = getSettings();
        const ch = getPanelTargetChar();
        if (ch) {
            st.adFallbacks[ch.avatar] = val;
        }
        if (!isGroupChat()) {
            st.adFallback = val;
        }
        saveSettings();
    });
    byId('ad_ce_fb_refresh').addEventListener('click', onRefresh);

    // ══ 박스 3: 감정표현 세부 설정 ══
    bindToggle('ad_ce_translate', 'adTranslate');
    bindToggle('ad_ce_multiple', 'adAllowMultiple');
    bindToggle('ad_ce_reroll', 'adReroll');
    bindToggle('ad_ce_prereveal', 'adPreReveal');
    bindToggle('ad_ce_skipslash', 'adSkipSlash');

    sync();
    syncCeControls();
    if (isEnabled()) refreshCeFolderAndFallback();
}

function mountSettingsPanel() {
    const wrapId = `pbj-${KEY}-settings`;
    if (document.getElementById(wrapId)) return;

    const wrap = document.createElement('div');
    wrap.id = wrapId;
    wrap.className = 'pbj-settings';

    const slot = document.getElementById(`pbj-panel-${KEY}`);
    if (slot) {
        wrap.innerHTML = BOXES_HTML;
        slot.replaceChildren(wrap);
    } else {
        const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!host) return;
        wrap.innerHTML = `
          <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
              <b>Butter :: Expressions</b>
              <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">${BOXES_HTML}</div>
          </div>`;
        host.append(wrap);
    }

    bindPanel(wrap);
}

/* ---------- 초기화 ---------- */

let initialized = false;
let lastCharKey = null;

export function init() {
    if (initialized) return;
    initialized = true;
    const s = getSettings();

    // Peanut / Jelly 및 공통 아바타 적용기와 연동할 브릿지 등록
    registerButterBridge({
        getExprAvatarPath: (m, ch = null) => {
            if (!isEnabled()) return null;
            const st = getSettings();
            const target = ch || resolveMessageChar(m);
            if (target && isCharExprDisabled(target)) return null;
            if (st.useExpressionsAvatar && st.exprToChat && m?.extra?.expr_avatar) {
                return toZoomSafePath(m.extra.expr_avatar);
            }
            return null;
        },
        isHolding: (msgId) => isEnabled() && isMessageHeld(msgId),
        getActiveFolder: (ch) => getActiveFolderForChar(ch),
        isCharDisabled: (ch) => isCharExprDisabled(ch),
        getSharedOptions: () => {
            const st = getSettings();
            return {
                allowMultiple: Boolean(st.adAllowMultiple),
                preReveal: Boolean(st.adPreReveal),
                skipSlash: Boolean(st.adSkipSlash),
            };
        },
        getFolderHints: () => {
            const st = getSettings();
            return {
                folders: Object.values(st.adFolders || {}),
                savedSubfolders: st.savedSubfolders || [],
            };
        },
    });

    const ctx = getContext();
    const { eventSource, event_types } = ctx;

    mountSettingsPanel();

    const syncCharIfNeeded = () => {
        const key = getChatContextKey();
        if (key !== lastCharKey) {
            lastCharKey = key;
            invalidateExprCache();
            syncCeControls();
            refreshCeFolderAndFallback();
            return true;
        }
        return false;
    };

    if (isEnabled()) {
        if (s.useExpressionsAvatar || s.exprToStanding) {
            disableBuiltinExpressions();
        }
        applyChatAvatars();
        updateStandingView();
        syncCharIfNeeded();
    }

    // 캐릭터 변경 감지 백업 폴링
    setInterval(() => {
        if (!isEnabled() || document.hidden) return;
        mountSettingsPanel();
        if (syncCharIfNeeded()) {
            applyChatAvatars();
            updateStandingView();
        }
    }, 2000);

    // 새 AI 메시지 수신 시 감정 분류 + 완성본 즉시 표시(adPreReveal)
    if (event_types?.MESSAGE_RECEIVED) {
        eventSource.on(event_types.MESSAGE_RECEIVED, (id) => {
            if (!isEnabled()) return;
            syncCharIfNeeded();

            const st = getSettings();
            const targetChat = getContext().chat;
            const targetMsg = targetChat?.[id];
            if (st.adSkipSlash && isSlashMade(targetMsg)) return;
            const targetChar = resolveMessageChar(targetMsg);
            const isTargetChar = Boolean(targetChar && !isCharExprDisabled(targetChar));

            const willClassifyAvatar = Boolean(st.useExpressionsAvatar && (st.exprToChat || st.exprToStanding) && !targetMsg?.extra?.expr_avatar);
            const shouldHold = Boolean(st.adPreReveal && isTargetChar && willClassifyAvatar);

            if (shouldHold) addMessageHold(id, 'butter');

            let holdTimer = null;
            if (shouldHold) holdTimer = setTimeout(() => releaseMessageHold(id, 'butter'), 6000);

            classifyAndStampIndependent(id, true)
                .then((applyFn) => {
                    if (holdTimer) {
                        clearTimeout(holdTimer);
                        holdTimer = null;
                    }
                    requestAnimationFrame(() => {
                        if (isEnabled() && typeof applyFn === 'function') {
                            try { applyFn(); } catch (e) { console.error('[PB&J Butter] apply error', e); }
                        }
                        if (shouldHold) {
                            requestAnimationFrame(() => releaseMessageHold(id, 'butter'));
                        }
                    });
                })
                .catch((err) => {
                    console.error('[PB&J Butter] classify error', err);
                    if (holdTimer) {
                        clearTimeout(holdTimer);
                        holdTimer = null;
                    }
                    if (shouldHold) releaseMessageHold(id, 'butter');
                });
        });
    }

    if (event_types?.CHAT_CHANGED) {
        let chatChangeTimer = null;
        eventSource.on(event_types.CHAT_CHANGED, () => {
            if (!isEnabled()) return;
            clearMessageHolds('butter');
            selectedGroupAvatar = null;
            invalidateExprCache();
            syncCharIfNeeded();
            clearTimeout(chatChangeTimer);
            chatChangeTimer = setTimeout(() => {
                if (!isEnabled()) return;
                syncCharIfNeeded();
                applyChatAvatars();
                updateStandingView();
            }, 50);
        });
    }

    for (const name of ['APP_READY', 'CHARACTER_EDITED', 'GROUP_UPDATED']) {
        if (event_types?.[name]) {
            eventSource.on(event_types[name], () => {
                if (!isEnabled()) return;
                if (name === 'APP_READY' && (getSettings().useExpressionsAvatar || getSettings().exprToStanding)) {
                    disableBuiltinExpressions();
                }
                if (name === 'GROUP_UPDATED') {
                    syncCharIfNeeded();
                    refreshCeFolderAndFallback();
                }
                applyChatAvatars();
                updateStandingView();
            });
        }
    }

    let standingRaf = 0;
    const scheduleStandingView = () => {
        if (standingRaf) return;
        standingRaf = requestAnimationFrame(() => {
            standingRaf = 0;
            if (isEnabled()) updateStandingView();
        });
    };

    for (const name of ['CHARACTER_MESSAGE_RENDERED', 'MESSAGE_SWIPED', 'MESSAGE_UPDATED', 'MESSAGE_EDITED']) {
        if (event_types?.[name]) {
            eventSource.on(event_types[name], (id) => {
                if (!isEnabled()) return;
                if (typeof id === 'number') {
                    if (isMessageHeld(id)) {
                        const el = document.querySelector(`#chat .mes[mesid="${id}"]`);
                        if (el) el.classList.add('ad-holding');
                        return;
                    }
                    applyMessageAvatarById(id);
                    scheduleStandingView();
                } else {
                    applyChatAvatars();
                    updateStandingView();
                }
            });
        }
    }

    // #chat: 새 메시지 추가 시 ad-holding 즉시 적용 + 아바타 반영
    const chatEl = document.getElementById('chat');
    if (chatEl) {
        new MutationObserver((mutations) => {
            if (!isEnabled()) return;
            const addedMes = [];
            for (let i = 0; i < mutations.length; i++) {
                const nodes = mutations[i].addedNodes;
                for (let j = 0; j < nodes.length; j++) {
                    const n = nodes[j];
                    if (n.nodeType !== 1) continue;
                    if (n.classList.contains('mes')) {
                        addedMes.push(n);
                    } else if (n.childElementCount > 0) {
                        const nested = n.querySelectorAll('.mes');
                        for (let k = 0; k < nested.length; k++) addedMes.push(nested[k]);
                    }
                }
            }
            if (!addedMes.length) return;
            const st = getSettings();
            const toApply = [];
            for (const el of addedMes) {
                const mesIdAttr = el.getAttribute('mesid');
                const mesId = mesIdAttr !== null ? Number(mesIdAttr) : NaN;
                if (st.adPreReveal && Number.isFinite(mesId) && isMessageHeld(mesId)) {
                    el.classList.add('ad-holding');
                    continue;
                }
                if (!st.adPreReveal || !el.classList.contains('ad-holding')) {
                    toApply.push(el);
                }
            }
            if (toApply.length && st.useExpressionsAvatar && st.exprToChat) {
                applyChatAvatars(toApply);
            }
        }).observe(chatEl, { childList: true });
    }

    // 모듈 on/off 스위치 즉시 반영
    document.addEventListener('pbj:toggle', (e) => {
        if (e.detail?.key !== KEY) return;
        if (e.detail.enabled) {
            const st = getSettings();
            if (st.useExpressionsAvatar || st.exprToStanding) {
                disableBuiltinExpressions();
            }
            lastCharKey = null;
            syncCharIfNeeded();
            applyChatAvatars();
            updateStandingView();
        } else {
            clearMessageHolds('butter');
            hideStandingView();
            applyChatAvatars();
        }
    });
}
