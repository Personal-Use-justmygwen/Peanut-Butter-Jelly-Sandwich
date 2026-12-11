// jelly.js - Jelly (Inline Expression Images)
// 하는 일:
//   1) AI 메시지 본문 안에 인라인 감정표현 이미지 표시 ([expr:LABEL] 태그 또는 별도 API 구간 분할 분류)
//   2) 인라인 전용 이미지 폴더 선택, 출현 확률, 기기별 이미지 너비, 프롬프트 탭 관리
//   3) 채팅 내 인라인 이미지 일괄 제거
// 설정 키: getAllSettings().jelly (구 butter 의 인라인 설정이 있으면 최초 1회 자동 마이그레이션)
// 의존: settings.js, pb-shared.js, butterknife.js

import { getContext } from '../../../../extensions.js';
import { getAllSettings, saveSettings } from './settings.js';
import { registerInterceptor } from './butterknife.js';
import {
    DIRECT_PROVIDER_OPTIONS,
    GENERATE_RAW_TIMEOUT_MS,
    INLINE_TAG_RE,
    MAX_REGISTERED_FOLDERS,
    addMessageHold,
    addPeanutSubfolder,
    bindWheelScroll,
    callDirectClassifierApi,
    clearMessageHolds,
    curChar,
    defaultAvatarUrl,
    discoverAllSpriteFolders,
    fetchAllSpriteGroups,
    fetchFolderSprites,
    fetchMultiFolderSprites,
    fillSelect,
    findBaseFolder,
    formatLabels,
    getActiveSpeakingChar,
    getBaseFolderCandidates,
    getButterActiveFolders,
    getButterSharedOptions,
    getCachedSpriteFolders,
    getGroupMembers,
    getMultiFolderSpritesSync,
    getProviderDefaultModel,
    isButterCharDisabled,
    isElVisible,
    isGroupChat,
    isMessageHeld,
    isSlashMade,
    normalizeFolderList,
    openSpriteActionModal,
    plainMessageText,
    preloadImage,
    registerJellyBridge,
    releaseMessageHold,
    resolveMessageChar,
    restoreTabScroll,
    safeDecode,
    safeFolderName,
    saveChatSoon,
    spriteFileInfo,
    spriteListCache,
    toZoomSafePath,
    trimSlashes,
    uniqueLabels,
    upsertFolderCacheEntry,
    withTimeout,
} from './pb-shared.js';

const KEY = 'jelly';
const INLINE_PROMPT_ID = 'alter_descriptions_inline';
const INLINE_SOURCES = ['ai', 'main', 'direct'];

const SINGLE_INLINE_PROMPT = 'At the very end of every reply, on its own new line, add exactly one expression tag in the form [expr:LABEL], where LABEL is the single best-matching label for the character\'s emotion or the scene in that reply. Choose LABEL only from this list: {{label2}}. Never explain or mention the tag in the story.';
const DEFAULT_INLINE_PROMPT = 'When the character\'s emotion or the scene changes significantly, insert an expression tag on its own line in the form [expr:LABEL], naturally placed where the shift occurs or at the end (maximum 1-2 tags per reply, only when appropriate). Choose LABEL only from this list: {{label2}}. Never explain or mention the tag in the story.';
const SINGLE_INLINE_LLM_PROMPT = 'Select the single best-matching image label for the last message (character, expression, location, time of day, or scene). Output ONLY the exact label string from the list below with no explanation, quotes, or punctuation. Available labels: {{label2}}';
const DEFAULT_INLINE_LLM_PROMPT = 'The message below is divided into numbered sections ([Part 1], [Part 2], ...). For EACH section, choose the single best-matching image label for the character\'s emotion or scene in that section, or write NONE if no image fits or the emotion has not changed. You MUST output one line for every section in order, strictly formatted as:\n1: LABEL\n2: LABEL\n(Example with 4 sections:\n1: smile\n2: NONE\n3: blush\n4: surprised)\nOutput ONLY those numbered lines with no explanation. Available labels: {{label2}}';

const DEFAULTS = {
    adInlinePrompts: [
        { name: 'Illustration Style', text: DEFAULT_INLINE_PROMPT },
        { name: 'Single at End', text: SINGLE_INLINE_PROMPT },
    ],
    adInlineActive: 0,
    adInlineDropLast: false,
    adInlineChance: 100,
    adInlineWidthPhone: 100,
    adInlineWidthTablet: 60,
    adInlineWidthPc: 45,
    adInlineSource: 'ai',
    adInlineDirectProvider: 'makersuite',
    adInlineDirectModel: 'gemini-2.5-flash',
    adInlineLlmPrompts: [
        { name: 'Illustration Style', text: DEFAULT_INLINE_LLM_PROMPT },
        { name: 'Single at End', text: SINGLE_INLINE_LLM_PROMPT },
    ],
    adInlineLlmActive: 0,
    adInlineFolders: {},
    savedSubfolders: [],
};

const MIGRATE_KEYS = Object.keys(DEFAULTS);
const BOOLEAN_SETTINGS = ['adInlineDropLast'];
const STRING_SETTINGS = ['adInlineDirectProvider', 'adInlineDirectModel'];

const PROMPT_SETS = {
    inline: { list: 'adInlinePrompts', active: 'adInlineActive', def: DEFAULT_INLINE_PROMPT, textarea: 'ad_inline_prompt', tabs: 'ad_inline_tabs' },
    inlineLlm: { list: 'adInlineLlmPrompts', active: 'adInlineLlmActive', def: DEFAULT_INLINE_LLM_PROMPT, textarea: 'ad_inline_llm_prompt', tabs: 'ad_inline_llm_tabs' },
};

const BUILTIN_PROMPTS = {
    inline: [
        { name: 'Illustration Style', text: DEFAULT_INLINE_PROMPT },
        { name: 'Single at End', text: SINGLE_INLINE_PROMPT },
    ],
    inlineLlm: [
        { name: 'Illustration Style', text: DEFAULT_INLINE_LLM_PROMPT },
        { name: 'Single at End', text: SINGLE_INLINE_LLM_PROMPT },
    ],
};

function isBuiltinPromptIndex(kind, i) {
    return Boolean(BUILTIN_PROMPTS[kind]) && i >= 0 && i < BUILTIN_PROMPTS[kind].length;
}

function enforceBuiltinPrompts(s) {
    for (const kind of Object.keys(BUILTIN_PROMPTS)) {
        const set = PROMPT_SETS[kind];
        const builtins = BUILTIN_PROMPTS[kind];
        const list = s[set.list];
        const isBuiltinName = (n) => builtins.some(b => b.name === n);
        const shapeOk = builtins.every((b, i) => list[i]?.name === b.name);
        if (shapeOk) {
            builtins.forEach((b, i) => {
                list[i].name = b.name;
                if (!String(list[i].text || '').trim()) list[i].text = b.text;
            });
            continue;
        }
        const cur = list[s[set.active]];
        const customs = list.filter(p => !isBuiltinName(p.name));
        let newActive = 0;
        if (cur) {
            const bi = builtins.findIndex(b => b.name === cur.name);
            if (bi >= 0) newActive = bi;
            else {
                const ci = customs.indexOf(cur);
                newActive = ci >= 0 ? ci + builtins.length : 0;
            }
        }
        const carry = (b) => {
            const existing = list.find(p => p.name === b.name);
            return { name: b.name, text: String(existing?.text || '').trim() ? existing.text : b.text };
        };
        s[set.list] = [...builtins.map(carry), ...customs];
        s[set.active] = newActive;
    }
}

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

function applyInlineWidth(s) {
    const st = document.documentElement.style;
    st.setProperty('--ad-iw-phone', s.adInlineWidthPhone + '%');
    st.setProperty('--ad-iw-tablet', s.adInlineWidthTablet + '%');
    st.setProperty('--ad-iw-pc', s.adInlineWidthPc + '%');
}

function migrateFromButter(s) {
    if (s._migratedFromButter) return;
    const butter = getAllSettings().butter;
    if (butter && typeof butter === 'object') {
        for (const k of MIGRATE_KEYS) {
            if (s[k] === undefined && butter[k] !== undefined) {
                s[k] = typeof butter[k] === 'object' && butter[k] !== null
                    ? JSON.parse(JSON.stringify(butter[k]))
                    : butter[k];
            }
        }
    }
    s._migratedFromButter = true;
    saveSettings();
}

let normalizedSettingsRef = null;
function getSettings() {
    const pantry = getAllSettings();
    if (!pantry[KEY]) pantry[KEY] = {};
    const s = pantry[KEY];
    if (s === normalizedSettingsRef) return s;

    migrateFromButter(s);

    normalizePromptSet(s, PROMPT_SETS.inline);
    normalizePromptSet(s, PROMPT_SETS.inlineLlm);
    enforceBuiltinPrompts(s);

    for (const key of BOOLEAN_SETTINGS) {
        if (typeof s[key] !== 'boolean') s[key] = DEFAULTS[key];
    }
    for (const key of STRING_SETTINGS) {
        if (typeof s[key] !== 'string') s[key] = DEFAULTS[key];
    }
    if (!s.adInlineFolders || typeof s.adInlineFolders !== 'object') s.adInlineFolders = {};
    if (!Array.isArray(s.savedSubfolders)) s.savedSubfolders = [];
    if (!INLINE_SOURCES.includes(s.adInlineSource)) s.adInlineSource = DEFAULTS.adInlineSource;
    s.adInlineChance = Number.isFinite(Number(s.adInlineChance))
        ? Math.min(100, Math.max(0, Math.round(Number(s.adInlineChance))))
        : DEFAULTS.adInlineChance;
    for (const k of ['adInlineWidthPhone', 'adInlineWidthTablet', 'adInlineWidthPc']) {
        const n = Number(s[k]);
        s[k] = Number.isFinite(n) ? Math.min(100, Math.max(10, Math.round(n))) : DEFAULTS[k];
    }

    normalizedSettingsRef = s;
    applyInlineWidth(s);
    return s;
}

const isEnabled = () => !!getSettings().enabled;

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

/* ---------- 그룹챗 / 대상 캐릭터 ---------- */

let selectedGroupAvatar = null;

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

function getPanelWrap() {
    return document.getElementById(`pbj-${KEY}-settings`);
}

function isSettingsPanelOpen() {
    return isElVisible(getPanelWrap());
}

/* ---------- 인라인 감정표현 ---------- */

function parseInlineLabels(mes, availableLabels) {
    const byLower = new Map(availableLabels.map(l => [l.toLowerCase(), l]));
    const out = [];
    for (const mt of String(mes || '').matchAll(INLINE_TAG_RE)) {
        const lb = byLower.get(mt[1].trim().toLowerCase());
        if (lb) out.push(lb);
    }
    return out;
}

const baseFolderByAvatar = new Map();
const inlineLoadTried = new Set();

function getPrimaryFoldersSync(ch) {
    if (!ch) return [];
    const butterFolders = getButterActiveFolders(ch);
    if (butterFolders.length) return butterFolders;
    const base = baseFolderByAvatar.get(ch.avatar);
    return base ? [base] : [];
}

function getInlineFoldersOverride(ch = null) {
    const target = ch || getPanelTargetChar();
    return target ? normalizeFolderList(getSettings().adInlineFolders?.[target.avatar], MAX_REGISTERED_FOLDERS) : [];
}

function getInlineActiveFoldersSync(ch = null) {
    const target = ch || getPanelTargetChar();
    if (!target) return [];
    const saved = getInlineFoldersOverride(target);
    if (saved.length) return saved;
    const base = baseFolderByAvatar.get(target.avatar);
    return base ? [base] : [];
}

function sameFolderLists(a, b) {
    return a.length === b.length && a.every((v, i) => v === b[i]);
}

function getInlineSpritesSync(ch = null) {
    const target = ch || getPanelTargetChar();
    if (!target) return [];
    return getMultiFolderSpritesSync(getInlineActiveFoldersSync(target));
}

function scheduleInlineSpriteLoad(ch = null) {
    const target = ch || getPanelTargetChar();
    if (!target || !isEnabled() || isButterCharDisabled(target)) return;
    const key = `${target.avatar}|${getPrimaryFoldersSync(target).join(',')}|${getInlineActiveFoldersSync(target).join(',')}`;
    if (inlineLoadTried.has(key)) return;
    inlineLoadTried.add(key);
    loadSpriteSets(target).then(() => renderAllInlineTags()).catch((e) => console.error('[PB&J Jelly] inline sprite load failed', e));
}

async function loadSpriteSets(ch) {
    let base = baseFolderByAvatar.get(ch.avatar) || '';
    let folders1 = getPrimaryFoldersSync(ch);
    let folders2 = getInlineActiveFoldersSync(ch);
    if (!folders1.length || !folders2.length) {
        if (!base) {
            base = (await findBaseFolder(ch)).baseFolder;
            if (base) baseFolderByAvatar.set(ch.avatar, base);
        }
        if (!folders1.length && base) folders1 = [base];
        if (!folders2.length && base) folders2 = [base];
    }
    const sprites1 = folders1.length ? await fetchMultiFolderSprites(folders1) : [];
    const sprites2 = sameFolderLists(folders1, folders2)
        ? sprites1
        : (folders2.length ? await fetchMultiFolderSprites(folders2) : []);
    return { sprites1, sprites2, folders1, folders2 };
}

function buildInlineLabels(sprites1, sprites2) {
    const labels1 = uniqueLabels(sprites1);
    const labels2 = uniqueLabels(sprites2);
    return { avail2: labels2, labels1, labels2 };
}

function fillLabelVars(text, labels1, labels2) {
    const str1 = formatLabels(labels1);
    const str2 = formatLabels(labels2);
    return text
        .replace(/\{\{label1\}\}/gi, () => str1)
        .replace(/\{\{(?:label2|labels)\}\}/gi, () => str2);
}

function rollInlineChance(s = getSettings()) {
    const p = Number(s.adInlineChance);
    if (!Number.isFinite(p) || p >= 100) return true;
    if (p <= 0) return false;
    return Math.random() * 100 < p;
}

async function refreshInlinePrompt(roll = false) {
    const ctx = getContext();
    if (typeof ctx.setExtensionPrompt !== 'function') return;
    const clear = () => ctx.setExtensionPrompt(INLINE_PROMPT_ID, '', 1, 0, false, 0);
    const s = getSettings();
    if (!isEnabled()) return clear();
    const ch = getActiveSpeakingChar();
    if (!ch || isButterCharDisabled(ch)) return clear();
    try {
        const { sprites1, sprites2 } = await loadSpriteSets(ch);
        if (s.adInlineSource !== 'ai') return clear();
        const { labels1, labels2, avail2 } = buildInlineLabels(sprites1, sprites2);
        if (!avail2.length) return clear();
        if (roll && !rollInlineChance(s)) return clear();
        const text = fillLabelVars(getActivePromptText('inline'), labels1, labels2);
        ctx.setExtensionPrompt(INLINE_PROMPT_ID, text, 1, 0, false, 0);
    } catch (e) {
        console.error('[PB&J Jelly] inline prompt failed', e);
        clear();
    }
}

function buildInlineLabelMap(sprites) {
    const byLabel = new Map();
    for (const sp of sprites) {
        const key = String(sp.label || '').toLowerCase();
        let list = byLabel.get(key);
        if (!list) {
            list = [];
            byLabel.set(key, list);
        }
        list.push(sp);
    }
    return byLabel;
}

function makeInlineCtx(ch = null) {
    const target = ch || getPanelTargetChar();
    const sprites = getInlineSpritesSync(target);
    const sameAsButter = target ? sameFolderLists(getPrimaryFoldersSync(target), getInlineActiveFoldersSync(target)) : false;
    return {
        ch: target,
        sameAsButter,
        sprites,
        byLabel: buildInlineLabelMap(sprites),
        multi: getButterSharedOptions().allowMultiple,
    };
}

function resolveInlineSrc(label, m, ic) {
    const lower = label.toLowerCase();
    const { sameAsButter, byLabel, multi } = ic;
    if (sameAsButter && m?.extra?.expr_avatar && String(m.extra.expr_label || '').toLowerCase() === lower) {
        return toZoomSafePath(m.extra.expr_avatar);
    }
    const matched = byLabel.get(lower);
    if (!matched?.length) return null;
    let sp = matched[0];
    if (matched.length > 1 && multi) {
        const seed = `${m?.send_date ?? ''}|${lower}`;
        let h = 0;
        for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
        sp = matched[h % matched.length];
    }
    return toZoomSafePath(sp.path);
}

function appendApiLabelImage(textEl, m, ic) {
    const label = m.extra?.inline_label;
    if (!label) return;
    const existing = textEl.querySelector('img.ad-inline-img[data-ad-api]');
    if (existing) {
        if (existing.dataset.adLabel !== label) {
            existing.dataset.adLabel = label;
            existing.alt = label;
            const src = resolveInlineSrc(label, m, ic);
            if (src && existing.getAttribute('src') !== src) existing.setAttribute('src', src);
        }
        return;
    }
    const src = resolveInlineSrc(label, m, ic);
    if (!src) {
        if (!ic.sprites.length) scheduleInlineSpriteLoad(ic.ch);
        return;
    }
    const img = document.createElement('img');
    img.className = 'ad-inline-img';
    img.dataset.adLabel = label;
    img.dataset.adApi = '1';
    img.alt = label;
    img.loading = 'lazy';
    img.setAttribute('src', src);
    textEl.append(img);
}

function renderInlineTagsInMes(mesEl, icCache = null) {
    const s = getSettings();
    const textEl = mesEl?.querySelector?.('.mes_text');
    if (!textEl) return;
    const idAttr = mesEl.getAttribute('mesid');
    const m = idAttr !== null ? getContext().chat?.[Number(idAttr)] : null;
    const ch = resolveMessageChar(m);
    const active = isEnabled() && Boolean(ch) && !isButterCharDisabled(ch);

    let ic = null;
    const getIc = () => {
        if (ic) return ic;
        if (icCache && ch) {
            const key = ch.avatar || ch.name || '';
            ic = icCache.get(key);
            if (!ic) {
                ic = makeInlineCtx(ch);
                icCache.set(key, ic);
            }
            return ic;
        }
        return (ic = makeInlineCtx(ch));
    };

    for (const img of textEl.querySelectorAll('img.ad-inline-img')) {
        const src = active ? resolveInlineSrc(img.dataset.adLabel || '', m, getIc()) : null;
        if (src) { if (img.getAttribute('src') !== src) img.setAttribute('src', src); }
        else if (active && !getIc().sprites.length) scheduleInlineSpriteLoad(ch);
        else img.remove();
    }
    if (!active || !m || m.is_user) return;
    appendApiLabelImage(textEl, m, getIc());
    if (!/\[expr:/i.test(textEl.textContent)) return;

    const walker = document.createTreeWalker(textEl, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => (n.parentElement?.closest('pre, code') || !/\[expr:/i.test(n.nodeValue))
            ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
        const frag = document.createDocumentFragment();
        const str = node.nodeValue;
        let last = 0;
        for (const mt of str.matchAll(INLINE_TAG_RE)) {
            frag.append(document.createTextNode(str.slice(last, mt.index)));
            last = mt.index + mt[0].length;
            const label = mt[1].trim();
            const src = resolveInlineSrc(label, m, getIc());
            if (src || !getIc().sprites.length) {
                const img = document.createElement('img');
                img.className = 'ad-inline-img';
                img.dataset.adLabel = label;
                img.alt = label;
                img.loading = 'lazy';
                if (src) img.setAttribute('src', src);
                else scheduleInlineSpriteLoad(ch);
                frag.append(img);
            }
        }
        frag.append(document.createTextNode(str.slice(last)));
        node.replaceWith(frag);
    }
}

function renderInlineTagsById(msgId) {
    if (!isEnabled()) return;
    const el = document.querySelector(`#chat .mes[mesid="${msgId}"]`);
    if (el) renderInlineTagsInMes(el);
}

function renderAllInlineTags() {
    const icCache = new Map();
    document.querySelectorAll('#chat .mes').forEach((el) => renderInlineTagsInMes(el, icCache));
}

function stripInlineTags(text) {
    const src = String(text ?? '');
    if (!/\[expr:/i.test(src)) return src;
    return src.replace(INLINE_TAG_RE, '').replace(/\n{3,}/g, '\n\n').trimEnd();
}

async function removeAllInlineImages() {
    const ctx = getContext();
    const chat = ctx.chat;
    if (!Array.isArray(chat) || !chat.length) {
        toastr?.info?.('No chat is open.');
        return;
    }
    const hasInline = (m) => /\[expr:/i.test(String(m?.mes ?? ''))
        || Boolean(m?.extra?.inline_label)
        || (Array.isArray(m?.swipes) && m.swipes.some((x) => /\[expr:/i.test(String(x ?? ''))))
        || (Array.isArray(m?.swipe_info) && m.swipe_info.some((x) => x?.extra?.inline_label));
    const ids = [];
    for (let i = 0; i < chat.length; i++) if (hasInline(chat[i])) ids.push(i);
    if (!ids.length) {
        toastr?.info?.('No inline images in this chat.');
        return;
    }
    if (!confirm(`Remove inline images from ${ids.length} message(s) in this chat? This cannot be undone.`)) return;

    for (const i of ids) {
        const m = chat[i];
        m.mes = stripInlineTags(m.mes);
        if (Array.isArray(m.swipes)) m.swipes = m.swipes.map(stripInlineTags);
        if (m.extra) delete m.extra.inline_label;
        if (Array.isArray(m.swipe_info)) for (const si of m.swipe_info) if (si?.extra) delete si.extra.inline_label;
    }

    await new Promise((resolve) => requestAnimationFrame(() => {
        for (const i of ids) {
            try {
                if (typeof ctx.updateMessageBlock === 'function') ctx.updateMessageBlock(i, chat[i]);
            } catch (e) { console.error('[PB&J Jelly] inline clear redraw failed', e); }
        }
        document.querySelectorAll('#chat .mes_text img.ad-inline-img').forEach((img) => img.remove());
        resolve();
    }));

    try { await ctx.saveChat?.(); } catch (e) { console.error('[PB&J Jelly] inline clear save failed', e); }
    toastr?.success?.(`Removed inline images from ${ids.length} message(s).`);
}

function splitMessageParagraphs(text) {
    const raw = String(text || '').trim();
    if (!raw) return { paras: [], sep: '\n\n' };
    const normalized = raw.replace(/<\/(?:p|div)>/gi, '\n\n').replace(/<(?:p|div)[^>]*>/gi, '').replace(/<br\s*\/?>/gi, '\n');

    const doubleBreak = normalized.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
    if (doubleBreak.length > 1) return { paras: doubleBreak, sep: '\n\n' };

    const singleBreak = normalized.split(/\n+/).map(p => p.trim()).filter(Boolean);
    if (singleBreak.length >= 2) return { paras: singleBreak, sep: '\n' };
    return { paras: [raw], sep: '\n\n' };
}

function buildMessageSections(paras) {
    const n = paras.length;
    if (!n) return [];
    const numSections = n <= 1 ? 1 : (n <= 4 ? 2 : (n <= 8 ? 3 : 4));
    if (numSections === 1) {
        return [{ num: 1, startIdx: 0, endIdx: n - 1, text: paras.join('\n\n') }];
    }
    const sections = [];
    let start = 0;
    for (let s = 0; s < numSections; s++) {
        const remainingSections = numSections - s;
        if (remainingSections === 1) {
            sections.push({ num: s + 1, startIdx: start, endIdx: n - 1, text: paras.slice(start).join('\n\n') });
            break;
        }
        const remainingLen = paras.slice(start).reduce((sum, p) => sum + p.length, 0);
        const target = remainingLen / remainingSections;
        const maxEnd = n - remainingSections;
        let end = start;
        let acc = paras[start].length;
        while (end < maxEnd && acc < target) {
            const nextAcc = acc + paras[end + 1].length;
            if (Math.abs(nextAcc - target) <= Math.abs(acc - target)) {
                end++;
                acc = nextAcc;
            } else {
                break;
            }
        }
        sections.push({ num: s + 1, startIdx: start, endIdx: end, text: paras.slice(start, end + 1).join('\n\n') });
        start = end + 1;
    }
    return sections;
}

function formatSectionsForPrompt(sections) {
    if (!sections.length) return '';
    return sections.map(sec => `[Part ${sec.num}]\n${sec.text}`).join('\n\n');
}

function parseSectionSlotResponse(resp, labels2, sections) {
    const raw = String(resp || '').trim();
    if (!raw || /^none$/i.test(raw)) return [];
    const totalParas = sections.length ? sections[sections.length - 1].endIdx + 1 : 1;
    const sortedLabels = [...labels2].sort((a, b) => b.length - a.length);
    const bySec = new Map();

    for (const line of raw.split(/\r?\n/)) {
        const cleaned = line.trim().replace(/^[-*•]+\s*/, '');
        if (!cleaned) continue;
        const re = /(?:part\s*|section\s*|paragraph\s*)?\[?(\d+)\]?[\s.:\-=]+([^\n\r,;]+?)(?=\s*(?:[,;]|\[\d+\]|$))/gi;
        let match;
        while ((match = re.exec(cleaned)) !== null) {
            const secNum = parseInt(match[1], 10);
            const tail = match[2].trim().toLowerCase();
            if (bySec.has(secNum)) continue;
            if (/^\[?none\]?$/i.test(tail)) {
                bySec.set(secNum, null);
                continue;
            }
            const found = sortedLabels.find(lb => tail === lb.toLowerCase()) || sortedLabels.find(lb => tail.includes(lb.toLowerCase()));
            if (found) bySec.set(secNum, found);
        }
    }

    const results = [];
    let prevLabelLower = '';
    const orderedSecs = [...bySec.keys()].sort((a, b) => a - b);
    for (const secNum of orderedSecs) {
        const label = bySec.get(secNum);
        if (!label) continue;
        const lower = label.toLowerCase();
        if (lower === prevLabelLower) continue;
        prevLabelLower = lower;
        const sec = sections.find(s => s.num === secNum) || sections[Math.min(sections.length - 1, Math.max(0, secNum - 1))];
        const p = sec ? sec.endIdx + 1 : totalParas;
        results.push({ p, label });
    }

    if (!results.length && !bySec.size) {
        const lowerResp = raw.toLowerCase();
        const found = sortedLabels.find(lb => lowerResp.includes(lb.toLowerCase()));
        if (found) results.push({ p: totalParas, label: found });
    }

    return results;
}

function insertInlineTagsIntoParagraphs(text, placements) {
    if (!placements || !placements.length) return text;
    const raw = String(text || '');
    if (/\[expr:/i.test(raw)) return raw;

    const { paras, sep } = splitMessageParagraphs(raw);
    if (!paras.length) return raw;

    const tagMap = new Map();
    for (const item of placements) {
        if (!item || !item.label) continue;
        const pIdx = Math.max(0, Math.min(paras.length - 1, (item.p || paras.length) - 1));
        if (!tagMap.has(pIdx)) tagMap.set(pIdx, []);
        tagMap.get(pIdx).push(`[expr:${item.label}]`);
    }

    const resultParas = paras.map((p, idx) => {
        const tags = tagMap.get(idx);
        if (!tags || !tags.length) return p;
        return `${p.trimEnd()}\n${tags.join('\n')}`;
    });

    return resultParas.join(sep);
}

const inlineApiPending = new WeakSet();
async function classifyInlineViaApi(msgId, deferApply = false) {
    const s = getSettings();
    if (!isEnabled() || s.adInlineSource === 'ai') return;
    const ctx = getContext();
    const targetChat = ctx.chat;
    const m = targetChat?.[msgId];
    const ch = resolveMessageChar(m);
    if (!ch || isButterCharDisabled(ch) || !m?.mes || inlineApiPending.has(m)) return;
    if (s.adInlineSource === 'main' && typeof ctx.generateRaw !== 'function') return;

    inlineApiPending.add(m);
    try {
        const { sprites1, sprites2 } = await loadSpriteSets(ch);
        const { labels1, labels2, avail2 } = buildInlineLabels(sprites1, sprites2);
        if (!avail2.length) return;

        const text = plainMessageText(m);
        if (!text) return;
        const { paras } = splitMessageParagraphs(text);
        const sections = buildMessageSections(paras);
        const promptInput = formatSectionsForPrompt(sections);
        if (!promptInput) return;

        const sysPrompt = fillLabelVars(getActivePromptText('inlineLlm'), labels1, labels2);
        const raw = s.adInlineSource === 'direct'
            ? await callDirectClassifierApi(sysPrompt, promptInput, { provider: s.adInlineDirectProvider, model: s.adInlineDirectModel })
            : await withTimeout(ctx.generateRaw({ prompt: promptInput, systemPrompt: sysPrompt }), GENERATE_RAW_TIMEOUT_MS, 'generateRaw(inline)');
        const resp = String(raw || '').trim();

        if (getContext().chat !== targetChat || targetChat[msgId] !== m) return;

        const placements = parseSectionSlotResponse(resp, labels2, sections);
        if (s.adInlineDropLast && s.adInlineLlmActive === 0 && placements.length >= 2 && placements[placements.length - 1].p >= paras.length) {
            placements.pop();
        }
        console.log('[PB&J Jelly] inline classify:', { msgId, char: ch.name, source: s.adInlineSource, parasCount: paras.length, sectionsCount: sections.length, resp, placements });
        if (!placements.length) return;

        const ic = makeInlineCtx(ch);
        await Promise.all(placements.map(pl => {
            const src = resolveInlineSrc(pl.label, m, ic);
            return src ? preloadImage(src) : Promise.resolve();
        }));
        if (getContext().chat !== targetChat || targetChat[msgId] !== m) return;

        const apply = () => {
            if (getContext().chat !== targetChat || targetChat[msgId] !== m) return;
            const newMes = insertInlineTagsIntoParagraphs(m.mes, placements);
            if (newMes !== m.mes) {
                m.mes = newMes;
                if (Array.isArray(m.swipes) && m.swipe_id !== undefined && m.swipes[m.swipe_id] !== undefined) {
                    m.swipes[m.swipe_id] = newMes;
                }
                saveChatSoon();
                try {
                    if (typeof ctx.updateMessageBlock === 'function') {
                        ctx.updateMessageBlock(msgId, m);
                    }
                } catch (e) {
                    console.error('[PB&J Jelly] updateMessageBlock failed', e);
                }
            }
            renderInlineTagsById(msgId);
        };
        if (deferApply) return apply;
        apply();
    } catch (err) {
        console.error('[PB&J Jelly] inline classify failed', err);
    } finally {
        inlineApiPending.delete(m);
    }
}

/* ---------- 설정 패널 헬퍼 ---------- */

let folderRefreshToken = 0;

function syncInlineSourceVisibility(wrap) {
    const source = getSettings().adInlineSource;
    const directSub = wrap.querySelector('#ad_inline_direct_sub');
    if (directSub) directSub.hidden = source !== 'direct';
    const llmEditor = wrap.querySelector('#ad_inline_llm_editor');
    if (llmEditor) llmEditor.hidden = source === 'ai';
    const aiEditor = wrap.querySelector('#ad_inline_prompt_editor');
    if (aiEditor) aiEditor.hidden = source !== 'ai';
}

function populateDirectProviders(wrap, selectId = 'ad_inline_provider', savedKey = 'adInlineDirectProvider') {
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

function renderInlinePreviewGrid(wrap, sprites, activeFolders = []) {
    const grid = wrap.querySelector('#ad_inline_preview_grid');
    const btn = wrap.querySelector('#ad_inline_preview_btn');
    const searchEl = wrap.querySelector('#ad_inline_preview_search');
    if (!grid || !btn) return;
    btn.title = `View images in folder (${sprites.length})`;
    btn.setAttribute('aria-label', btn.title);

    const folders = Array.isArray(activeFolders) ? activeFolders : (activeFolders ? [activeFolders] : []);
    const multiFolder = folders.length > 1;

    const q = String(searchEl?.value ?? '').trim().toLowerCase();
    const filtered = q
        ? sprites.filter(s => {
            const fn = spriteFileInfo(s).fileName.toLowerCase();
            return fn.includes(q) || (s.label || '').toLowerCase().includes(q) || (s.folder || '').toLowerCase().includes(q);
        })
        : sprites;

    grid.replaceChildren();
    if (!filtered.length) {
        const empty = document.createElement('small');
        empty.className = 'pbj-desc';
        empty.style.gridColumn = '1 / -1';
        empty.textContent = q
            ? `No images match "${q}".`
            : 'There are no image files directly in the selected folder(s). Please check whether they are in a subfolder.';
        grid.append(empty);
        return;
    }
    for (const s of filtered) {
        const fileName = safeDecode((s.path || '').split('?')[0].split('/').pop() || s.label);
        const targetFolder = s.folder || folders[0] || '';
        const cell = document.createElement('div');
        cell.className = 'pbj-jl-preview-cell';
        cell.title = multiFolder && targetFolder
            ? `[${targetFolder}] ${fileName}\nClick to rename or delete`
            : `${fileName}\nClick to rename or delete`;
        const img = document.createElement('img');
        img.src = s.path;
        img.loading = 'lazy';
        const span = document.createElement('span');
        span.textContent = s.label || fileName;
        cell.append(img, span);
        cell.addEventListener('click', () => openSpriteActionModal(targetFolder, s, () => {
            refreshInlineFolders(false);
            renderAllInlineTags();
        }));
        grid.append(cell);
    }
}

async function applyInlineFoldersOverride(folderPaths, openPreview = false) {
    const wrap = getPanelWrap();
    if (openPreview && wrap) {
        const previewWrap = wrap.querySelector('#ad_inline_preview_wrap');
        const btn = wrap.querySelector('#ad_inline_preview_btn');
        if (previewWrap && btn) {
            previewWrap.hidden = false;
            btn.classList.add('pbj-active');
            btn.setAttribute('aria-expanded', 'true');
        }
    }

    const ch = getPanelTargetChar();
    const list = normalizeFolderList(folderPaths, MAX_REGISTERED_FOLDERS);
    if (ch) {
        const st = getSettings();
        const base = baseFolderByAvatar.get(ch.avatar) || getBaseFolderCandidates(ch).roots[0] || '';
        if (!list.length || (list.length === 1 && list[0] === base)) {
            delete st.adInlineFolders[ch.avatar];
        } else {
            st.adInlineFolders[ch.avatar] = list;
        }
        saveSettings();
        if (list.length) {
            try { await fetchMultiFolderSprites(list); } catch { /* ignore */ }
        }
    }
    await refreshInlineFolders();
    await refreshInlinePrompt();
    renderAllInlineTags();
}

function renderInlineFolderSlots(wrap) {
    const host = wrap.querySelector('#ad_inline_folder_slots');
    const addBtn = wrap.querySelector('#ad_inline_folder_add');
    const countEl = wrap.querySelector('#ad_inline_folder_count');
    if (!host) return;

    const allOpts = wrap._adInlineFolderOptions || [];
    const activeFolders = normalizeFolderList(wrap._adInlineActiveFolders, MAX_REGISTERED_FOLDERS);
    const hasTarget = Boolean(wrap._adInlineTargetAvatar);
    const extraEmpty = hasTarget && Boolean(wrap._adInlinePendingSlot) && activeFolders.length < MAX_REGISTERED_FOLDERS;
    const slotValues = !hasTarget
        ? ['']
        : (extraEmpty ? [...activeFolders, ''] : (activeFolders.length ? activeFolders : ['']));

    host.replaceChildren();
    slotValues.forEach((val, idx) => {
        const row = document.createElement('div');
        row.className = 'pbj-jl-folder-slot';

        if (slotValues.length > 1) {
            const num = document.createElement('span');
            num.className = 'pbj-jl-slot-num';
            num.textContent = String(idx + 1);
            row.append(num);
        }

        const select = document.createElement('select');
        select.className = 'text_pole pbj-jl-folder-select';
        select.title = `Inline image folder ${idx + 1}`;
        select.disabled = !hasTarget;

        const otherSelected = new Set(activeFolders.filter((_, i) => i !== idx));
        const opts = [];
        if (!hasTarget) {
            opts.push(['', isGroupChat() ? 'No group members found' : 'Please open a chat first']);
        } else {
            if (!val) opts.push(['', 'Select a folder...']);
            for (const [optVal, optLabel] of allOpts) {
                opts.push([optVal, optLabel]);
            }
            if (val && !opts.some(([v]) => v === val)) {
                opts.push([val, `📁 ${val}`]);
            }
        }
        fillSelect(select, opts, val);
        if (hasTarget) {
            for (const opt of select.options) {
                if (opt.value && otherSelected.has(opt.value)) opt.disabled = true;
            }
        }

        select.addEventListener('change', (e) => {
            const newVal = String(e.target.value || '');
            const next = [...activeFolders];
            if (idx < next.length) {
                if (newVal) next[idx] = newVal;
                else next.splice(idx, 1);
            } else if (newVal) {
                next.push(newVal);
            }
            wrap._adInlinePendingSlot = false;
            applyInlineFoldersOverride(next, true);
        });
        row.append(select);

        if (hasTarget && val.includes('/')) {
            const upBtn = document.createElement('button');
            upBtn.type = 'button';
            upBtn.className = 'pbj-jl-icon-btn';
            upBtn.title = 'Go to parent folder';
            upBtn.setAttribute('aria-label', 'Go to parent folder');
            upBtn.innerHTML = '<i class="fa-solid fa-arrow-up"></i>';
            upBtn.addEventListener('click', () => {
                const parent = val.split('/')[0];
                const next = [...activeFolders];
                next[idx] = parent;
                wrap._adInlinePendingSlot = false;
                applyInlineFoldersOverride(next, true);
            });
            row.append(upBtn);
        }

        if (hasTarget && slotValues.length > 1) {
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'pbj-jl-icon-btn pbj-jl-slot-del';
            delBtn.title = 'Remove folder';
            delBtn.setAttribute('aria-label', 'Remove folder');
            delBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
            delBtn.addEventListener('click', () => {
                if (idx >= activeFolders.length) {
                    wrap._adInlinePendingSlot = false;
                    renderInlineFolderSlots(wrap);
                } else {
                    const next = activeFolders.filter((_, i) => i !== idx);
                    wrap._adInlinePendingSlot = false;
                    applyInlineFoldersOverride(next, true);
                }
            });
            row.append(delBtn);
        }

        host.append(row);
    });

    if (countEl) countEl.textContent = String(hasTarget ? activeFolders.length : 0);
    if (addBtn) {
        addBtn.disabled = !hasTarget || activeFolders.length >= MAX_REGISTERED_FOLDERS || extraEmpty;
    }
}

function renderGroupMemberPicker(wrap) {
    const box = wrap.querySelector('#ad_inline_group_wrap');
    const listEl = wrap.querySelector('#ad_inline_member_list');
    const inlineBadgeEl = wrap.querySelector('#ad_inline_member_badge');
    if (!box || !listEl) return;

    const groupMode = isGroupChat();
    box.hidden = !groupMode;
    if (!groupMode) {
        if (inlineBadgeEl) { inlineBadgeEl.hidden = true; inlineBadgeEl.textContent = ''; }
        return;
    }

    const members = getGroupMembers();
    const target = getPanelTargetChar();
    const s = getSettings();

    listEl.replaceChildren();
    if (!members.length) {
        const empty = document.createElement('small');
        empty.className = 'pbj-desc';
        empty.textContent = 'No members in this group chat.';
        listEl.append(empty);
        if (inlineBadgeEl) { inlineBadgeEl.hidden = true; inlineBadgeEl.textContent = ''; }
        return;
    }

    for (const ch of members) {
        const active = target && ch.avatar === target.avatar;
        const disabled = isButterCharDisabled(ch);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pbj-jl-member-chip';
        if (active) btn.classList.add('pbj-jl-member-active');
        if (disabled) btn.classList.add('pbj-jl-member-off');
        const ownFolders = getInlineFoldersOverride(ch);
        const folderHint = ownFolders.length ? ` (${ownFolders.join(', ')})` : '';
        btn.title = `${ch.name}${folderHint}${disabled ? ' [Off in Butter]' : ''}`;

        const img = document.createElement('img');
        img.src = defaultAvatarUrl(ch);
        img.alt = ch.name;
        img.loading = 'lazy';

        const nameSpan = document.createElement('span');
        nameSpan.textContent = ch.name;

        btn.append(img, nameSpan);
        if (disabled) {
            const offIcon = document.createElement('i');
            offIcon.className = 'fa-solid fa-eye-slash pbj-jl-member-off-icon';
            btn.append(offIcon);
        }
        btn.addEventListener('click', () => {
            if (selectedGroupAvatar === ch.avatar) return;
            selectedGroupAvatar = ch.avatar;
            wrap._adInlinePendingSlot = false;
            refreshInlineFolders();
        });
        listEl.append(btn);
    }

    if (inlineBadgeEl) {
        if (target) {
            inlineBadgeEl.textContent = target.name;
            inlineBadgeEl.hidden = false;
        } else {
            inlineBadgeEl.hidden = true;
            inlineBadgeEl.textContent = '';
        }
    }
}

async function refreshInlineFolders(forceScan = false) {
    const wrap = getPanelWrap();
    if (!wrap) return;
    const s = getSettings();
    if (!forceScan && !isEnabled() && !isSettingsPanelOpen()) return;

    const token = ++folderRefreshToken;
    renderGroupMemberPicker(wrap);

    const ch = getPanelTargetChar();
    const statusEl = wrap.querySelector('#ad_inline_folder_status');
    const inputEl = wrap.querySelector('#ad_inline_folder_input');

    if (!ch) {
        if (statusEl) {
            statusEl.textContent = isGroupChat()
                ? 'Add members to this group chat to configure their inline folders.'
                : 'Open a character or group chat to load folders.';
        }
        wrap._adInlineSprites = [];
        wrap._adInlineActiveFolders = [];
        wrap._adInlineEffectiveFolders = [];
        wrap._adInlineFolderOptions = [];
        wrap._adInlineTargetAvatar = null;
        wrap._adInlinePendingSlot = false;
        renderInlineFolderSlots(wrap);
        renderInlinePreviewGrid(wrap, [], []);
        return;
    }

    const [{ baseFolder, groups }, allFolders] = await Promise.all([
        fetchAllSpriteGroups(ch),
        (forceScan || isSettingsPanelOpen()) ? discoverAllSpriteFolders(forceScan) : getCachedSpriteFolders(),
    ]);
    if (token !== folderRefreshToken) return;

    if (baseFolder) baseFolderByAvatar.set(ch.avatar, baseFolder);
    const savedFolders = getInlineFoldersOverride(ch);
    const activeFolders = savedFolders.length ? savedFolders : (baseFolder ? [baseFolder] : []);
    const inlineSprites = activeFolders.length ? await fetchMultiFolderSprites(activeFolders) : [];
    if (token !== folderRefreshToken) return;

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
    for (const folder of activeFolders) {
        if (!optSeen.has(folder)) {
            const cnt = spriteListCache.get(safeFolderName(folder))?.length ?? 0;
            pushOpt(folder, `📁 ${folder} (${cnt})`);
        }
    }

    if (wrap._adInlineTargetAvatar !== ch.avatar) wrap._adInlinePendingSlot = false;
    wrap._adInlineTargetAvatar = ch.avatar;
    wrap._adInlineFolderOptions = folderOptions;
    wrap._adInlineSprites = inlineSprites;
    wrap._adInlineActiveFolders = activeFolders;
    wrap._adInlineEffectiveFolders = activeFolders;

    const charPrefix = isGroupChat() ? `[${ch.name}] ` : '';
    if (statusEl) {
        statusEl.textContent = activeFolders.length > 1
            ? `${charPrefix}Current folders (${activeFolders.length}/${MAX_REGISTERED_FOLDERS}): ${activeFolders.join(', ')} (${inlineSprites.length})`
            : `${charPrefix}Current folder: ${activeFolders[0] || '(none)'} (${inlineSprites.length})`;
    }
    if (inputEl) {
        const lastEff = activeFolders[activeFolders.length - 1] || baseFolder || '';
        const root = lastEff.includes('/') ? lastEff.split('/')[0] : lastEff;
        inputEl.placeholder = root
            ? `Enter a subfolder name inside ${root} (e.g. dress)`
            : 'Enter subfolder name (e.g. dress)';
    }

    renderInlineFolderSlots(wrap);
    renderInlinePreviewGrid(wrap, inlineSprites, activeFolders);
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
    if (kind === 'inline') refreshInlinePrompt();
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
    if (kind === 'inline') refreshInlinePrompt();
}

function promptDelete(wrap, kind) {
    const set = PROMPT_SETS[kind];
    const s = getSettings();
    if (s[set.list].length <= 1) return;
    if (isBuiltinPromptIndex(kind, s[set.active])) return;
    if (!confirm(`"${promptName(kind, s[set.active])}" 을(를) 삭제할까요?`)) return;
    s[set.list].splice(s[set.active], 1);
    s[set.active] = Math.max(0, s[set.active] - 1);
    promptLoadToTextarea(wrap, kind);
    saveSettings();
    renderPromptTabs(wrap, kind);
    if (kind === 'inline') refreshInlinePrompt();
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
    const locked = isBuiltinPromptIndex(kind, s[set.active]);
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
    if (!locked) $info.append($pen);
    $row.append($info);

    if (list.length > 1 && !locked) {
        const $del = $('<div class="alterdesc-dot alterdesc-del" title="이 프롬프트 삭제"><i class="fa-solid fa-trash-can"></i></div>');
        $del.on('click', (e) => { e.preventDefault(); e.stopPropagation(); promptDelete(wrap, kind); });
        $row.append($del);
    }

    $(host).append($row);

    if (kind === 'inlineLlm') {
        const show = s[set.active] === 0;
        const row = wrap.querySelector('#ad_inline_droplast_row');
        const desc = wrap.querySelector('#ad_inline_droplast_desc');
        const btn = wrap.querySelector('#ad_inline_droplast_info_btn');
        if (row) row.hidden = !show;
        if (desc && !show) {
            desc.hidden = true;
            btn?.setAttribute('aria-expanded', 'false');
            btn?.classList.remove('pbj-active');
        }
    }

    requestAnimationFrame(() => restoreTabScroll(host.querySelector('.alterdesc-scroller'), prevScroll, scrollToEnd));
}

function syncInlineControls() {
    const wrap = getPanelWrap();
    if (!wrap) return;
    const s = getSettings();

    const inlineEl = wrap.querySelector('#ad_inline_prompt');
    if (inlineEl && document.activeElement !== inlineEl) inlineEl.value = s.adInlinePrompts[s.adInlineActive]?.text ?? '';
    renderPromptTabs(wrap, 'inline');

    wrap.querySelector('#ad_inline_source').value = s.adInlineSource;
    const chanceEl = wrap.querySelector('#ad_inline_chance');
    if (chanceEl && document.activeElement !== chanceEl) chanceEl.value = String(s.adInlineChance);
    for (const [id, key] of [['ad_inline_w_phone', 'adInlineWidthPhone'], ['ad_inline_w_tablet', 'adInlineWidthTablet'], ['ad_inline_w_pc', 'adInlineWidthPc']]) {
        const el = wrap.querySelector('#' + id);
        if (el && document.activeElement !== el) el.value = String(s[key]);
    }
    syncInlineSourceVisibility(wrap);
    populateDirectProviders(wrap, 'ad_inline_provider', 'adInlineDirectProvider');
    const inlineModelEl = wrap.querySelector('#ad_inline_model');
    if (inlineModelEl && document.activeElement !== inlineModelEl) inlineModelEl.value = s.adInlineDirectModel || '';
    const inlineLlmEl = wrap.querySelector('#ad_inline_llm_prompt');
    if (inlineLlmEl && document.activeElement !== inlineLlmEl) inlineLlmEl.value = s.adInlineLlmPrompts[s.adInlineLlmActive]?.text ?? '';
    renderPromptTabs(wrap, 'inlineLlm');
    const dropLastEl = wrap.querySelector('#ad_inline_droplast');
    if (dropLastEl) dropLastEl.checked = Boolean(s.adInlineDropLast);
}

/* ---------- 설정 패널 UI (#pbj-panel-jelly) ---------- */

const BOXES_HTML = `
  <!-- 박스 1: 인라인 감정표현 폴더 · 소스 · 프롬프트 -->
  <fieldset class="pbj-box">
    <legend><i class="fa-solid fa-comment-dots"></i>Inline Expression</legend>

    <div class="pbj-item">
      <div class="pbj-field pbj-jl-group-box" id="ad_inline_group_wrap" hidden>
        <div class="pbj-field-head">
          <span class="pbj-field-name"><i class="fa-solid fa-users" style="margin-right:4px;"></i>Group Member</span>
        </div>
        <small class="pbj-desc">Select a member to choose their inline image folder.</small>
        <div class="pbj-jl-member-list" id="ad_inline_member_list"></div>
      </div>

      <div class="pbj-field">
        <div class="pbj-field-head">
          <span class="pbj-field-name">Image Folder <small class="pbj-jl-member-badge" id="ad_inline_member_badge" hidden></small></span>
          <span class="pbj-head-btns">
            <button type="button" class="pbj-reset pbj-edit-btn" id="ad_inline_folder_info_btn"
                    title="Show details" aria-label="Show details" aria-expanded="false">
              <i class="fa-solid fa-circle-info"></i>
            </button>
            <button type="button" class="pbj-reset pbj-edit-btn" id="ad_inline_preview_btn"
                    title="Preview images in folder" aria-label="Preview images in folder" aria-expanded="false">
              <i class="fa-solid fa-images"></i>
            </button>
            <button type="button" class="pbj-reset" id="ad_inline_folder_refresh"
                    title="Refresh folders and images" aria-label="Refresh">
              <i class="fa-solid fa-arrows-rotate"></i>
            </button>
          </span>
        </div>
        <small class="pbj-desc" id="ad_inline_folder_info" hidden style="margin-bottom:4px;">Images in the registered folder(s) (up to 3) are passed as <code>{{label2}}</code>.</small>
        <div class="pbj-field-head pbj-jl-folder-status-row">
          <small class="pbj-desc" id="ad_inline_folder_status"></small>
          <button type="button" id="ad_inline_folder_add" class="pbj-jl-btn pbj-jl-folder-add-btn" title="Register another inline image folder (up to 3)">
            <i class="fa-solid fa-plus"></i> Add folder (<span id="ad_inline_folder_count">0</span>/3)
          </button>
        </div>
        <div id="ad_inline_folder_slots" class="pbj-jl-folder-slots"></div>
        <div class="pbj-jl-input-row">
          <input type="text" id="ad_inline_folder_input" class="text_pole" placeholder="Enter subfolder name (e.g. dress)">
          <button type="button" id="ad_inline_folder_apply" class="pbj-jl-btn">Add subfolder</button>
        </div>
        <small class="pbj-desc">If needed, enter a subfolder name inside the selected main folder to find it and add it to the list.</small>
        <small class="pbj-desc pbj-warn" id="ad_inline_folder_msg" hidden></small>
        <div class="pbj-jl-preview-wrap" id="ad_inline_preview_wrap" hidden>
          <input type="search" id="ad_inline_preview_search" class="text_pole pbj-jl-preview-search" placeholder="Search image name">
          <div class="pbj-jl-preview-grid" id="ad_inline_preview_grid"></div>
        </div>
      </div>

      <div class="pbj-jl-divider" role="separator"></div>

      <div class="pbj-field">
        <div class="pbj-field-head">
          <label class="pbj-field-name" for="ad_inline_source">Expression source</label>
        </div>
        <select id="ad_inline_source" class="text_pole">
          <option value="ai">Sent with the prompt (no extra request)</option>
          <option value="main">Main API (extra request)</option>
          <option value="direct">Secondary API (extra request)</option>
        </select>
      </div>

      <div class="pbj-modes" id="ad_inline_direct_sub" style="padding-left:0;" hidden>
        <label class="pbj-field" for="ad_inline_provider">
          <span class="pbj-field-name">Provider</span>
          <select id="ad_inline_provider" class="text_pole">
            ${DIRECT_PROVIDER_OPTIONS}
          </select>
        </label>
        <div class="pbj-field">
          <div class="pbj-field-head">
            <label class="pbj-field-name" for="ad_inline_model">Model</label>
          </div>
          <input type="text" id="ad_inline_model" class="text_pole" placeholder="e.g. gemini-2.5-flash, gpt-4o-mini">
        </div>
        <small class="pbj-desc">Independent from Butter’s Classifier API. Uses the API key already saved in SillyTavern for this provider.</small>
      </div>

      <div class="pbj-jl-tpl-editor" id="ad_inline_llm_editor" hidden>
        <div class="pbj-head pbj-head-row">
          <span>LLM Prompt</span>
          <span class="pbj-head-btns">
            <button type="button" class="pbj-reset pbj-edit-btn" id="ad_inline_llm_info_btn"
                    title="Show details" aria-label="Show details" aria-expanded="false">
              <i class="fa-solid fa-circle-info"></i>
            </button>
            <button type="button" class="pbj-reset" id="ad_inline_llm_reset" title="Reset this prompt to default" aria-label="Reset to default">
              <i class="fa-solid fa-rotate-left"></i>
            </button>
          </span>
        </div>
        <small class="pbj-desc" id="ad_inline_llm_info" hidden>The instruction sent to the API every time an AI message arrives. The message is split into sections by length (the AI may put an image after any section, including the last one, or answer NONE for a section), and one label is chosen per section so images appear between paragraphs. You can keep several prompts and switch between them with the number tabs; only the selected one is used.</small>
        <div id="ad_inline_llm_tabs"></div>
        <div class="pbj-opt pbj-opt-row" id="ad_inline_droplast_row" hidden>
          <label class="pbj-opt-main" for="ad_inline_droplast">
            <span class="pbj-opt-title">Remove the last image</span>
          </label>
          <span class="pbj-head-btns">
            <button type="button" class="pbj-reset pbj-edit-btn" id="ad_inline_droplast_info_btn"
                    title="Show details" aria-label="Show details" aria-expanded="false">
              <i class="fa-solid fa-circle-info"></i>
            </button>
            <label class="pbj-switch" for="ad_inline_droplast">
              <input type="checkbox" id="ad_inline_droplast"><span class="pbj-slider"></span>
            </label>
          </span>
        </div>
        <small class="pbj-desc" id="ad_inline_droplast_desc" hidden>When there are 2 or more images, removes the trailing image attached at the very bottom rather than inserted within the text.</small>
        <textarea id="ad_inline_llm_prompt" class="text_pole" rows="3"></textarea>
        <small class="pbj-desc pbj-jl-vars">Available variables: <code>{{label1}}</code>, <code>{{label2}}</code></small>
      </div>

      <div class="pbj-jl-tpl-editor" id="ad_inline_prompt_editor">
        <div class="pbj-head pbj-head-row">
          <span>Inline Prompt</span>
          <span class="pbj-head-btns">
            <button type="button" class="pbj-reset pbj-edit-btn" id="ad_inline_prompt_info_btn"
                    title="Show details" aria-label="Show details" aria-expanded="false">
              <i class="fa-solid fa-circle-info"></i>
            </button>
            <button type="button" class="pbj-reset" id="ad_inline_reset" title="Reset this prompt to default" aria-label="Reset to default">
              <i class="fa-solid fa-rotate-left"></i>
            </button>
          </span>
        </div>
        <small class="pbj-desc" id="ad_inline_prompt_info" hidden>Added to the main AI’s prompt at the bottom of the chat every time it generates a reply. It tells the AI to insert expression tags using labels from your folder (e.g. naturally placed at emotional shifts or at the end, up to 1-2 tags). You can keep several prompts and switch between them with the number tabs; only the selected one is used.</small>
        <div id="ad_inline_tabs"></div>
        <textarea id="ad_inline_prompt" class="text_pole" rows="4"></textarea>
        <small class="pbj-desc pbj-jl-vars">Available variables: <code>{{label1}}</code>, <code>{{label2}}</code></small>
        <small class="pbj-desc pbj-jl-vars">Keep the tag format <code>[expr:LABEL]</code>.</small>
      </div>
    </div>
  </fieldset>

  <!-- 박스 2: 인라인 표시 설정 (확률 · 크기 · 일괄 제거) -->
  <fieldset class="pbj-box">
    <legend><i class="fa-solid fa-sliders"></i>Inline Settings</legend>

    <div class="pbj-item">
      <div class="pbj-field">
        <div class="pbj-field-head">
          <label class="pbj-field-name" for="ad_inline_chance">Image probability (%)</label>
          <button type="button" class="pbj-reset pbj-edit-btn" id="ad_inline_chance_info_btn"
                  title="Show details" aria-label="Show details" aria-expanded="false">
            <i class="fa-solid fa-circle-info"></i>
          </button>
        </div>
        <small class="pbj-desc" id="ad_inline_chance_info" hidden>Chance of using an inline image for each new reply. 100 = every reply, 0 = never. For “Sent with the prompt”, the instruction is only added to the prompt when the roll succeeds.</small>
        <input type="number" id="ad_inline_chance" class="text_pole" min="0" max="100" step="1" value="100">
      </div>

      <div class="pbj-field">
        <div class="pbj-field-head">
          <span class="pbj-field-name">Image width (%)</span>
          <button type="button" class="pbj-reset pbj-edit-btn" id="ad_inline_width_info_btn"
                  title="Show details" aria-label="Show details" aria-expanded="false">
            <i class="fa-solid fa-circle-info"></i>
          </button>
        </div>
        <small class="pbj-desc" id="ad_inline_width_info" hidden>Width of inline images relative to the message text (10–100). Applied by screen size: Phone (≤600px) / Tablet (601–1024px) / PC (&gt;1024px).</small>
        <div style="display:flex; gap:8px;">
          <label style="flex:1;"><small>Phone</small><input type="number" id="ad_inline_w_phone" class="text_pole" min="10" max="100" step="1" value="100"></label>
          <label style="flex:1;"><small>Tablet</small><input type="number" id="ad_inline_w_tablet" class="text_pole" min="10" max="100" step="1" value="60"></label>
          <label style="flex:1;"><small>PC</small><input type="number" id="ad_inline_w_pc" class="text_pole" min="10" max="100" step="1" value="45"></label>
        </div>
      </div>
    </div>

    <div class="pbj-item">
      <button type="button" id="ad_inline_clear" class="pbj-jl-btn">Remove all inline images in this chat</button>
    </div>
  </fieldset>
`;

function bindPanel(wrap) {
    const byId = (id) => wrap.querySelector(`#${id}`);
    const settings = getSettings();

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
            after?.();
        });
    };

    const triggerLazyScan = () => {
        setTimeout(() => {
            if (isSettingsPanelOpen()) refreshInlineFolders();
        }, 50);
    };
    document.querySelector(`.pbj-tab[data-pbj-tab="${KEY}"]`)?.addEventListener('click', triggerLazyScan);
    wrap.closest('.inline-drawer')?.querySelector('.inline-drawer-toggle')?.addEventListener('click', triggerLazyScan);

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
            const builtin = BUILTIN_PROMPTS[kind]?.[st[set.active]];
            if (st[set.list][st[set.active]]) st[set.list][st[set.active]].text = builtin ? builtin.text : set.def;
            promptLoadToTextarea(wrap, kind);
            saveSettings();
            after?.();
        });
    };

    bindReveal('ad_inline_preview_btn', 'ad_inline_preview_wrap');
    bindReveal('ad_inline_chance_info_btn', 'ad_inline_chance_info');
    bindReveal('ad_inline_width_info_btn', 'ad_inline_width_info');
    bindReveal('ad_inline_folder_info_btn', 'ad_inline_folder_info');
    bindReveal('ad_inline_llm_info_btn', 'ad_inline_llm_info');
    bindReveal('ad_inline_droplast_info_btn', 'ad_inline_droplast_desc');
    bindReveal('ad_inline_prompt_info_btn', 'ad_inline_prompt_info');

    bindPromptSet('inline', 'ad_inline_reset', () => refreshInlinePrompt());
    bindPromptSet('inlineLlm', 'ad_inline_llm_reset');
    bindDirectApi('ad_inline_provider', 'ad_inline_model', 'adInlineDirectProvider', 'adInlineDirectModel');
    bindToggle('ad_inline_droplast', 'adInlineDropLast');

    byId('ad_inline_folder_refresh').addEventListener('click', () => {
        syncInlineControls();
        refreshInlineFolders(true);
    });

    byId('ad_inline_folder_add').addEventListener('click', () => {
        const cur = normalizeFolderList(wrap._adInlineActiveFolders, MAX_REGISTERED_FOLDERS);
        if (!wrap._adInlineTargetAvatar || cur.length >= MAX_REGISTERED_FOLDERS) return;
        wrap._adInlinePendingSlot = true;
        renderInlineFolderSlots(wrap);
        const selects = wrap.querySelectorAll('#ad_inline_folder_slots select');
        selects[selects.length - 1]?.focus();
    });

    const handleInlineFolderApply = async () => {
        const ch = getPanelTargetChar();
        const msg = byId('ad_inline_folder_msg');
        msg.hidden = true;
        if (!ch) {
            msg.textContent = isGroupChat()
                ? 'Please select a group member first.'
                : 'Please open a character or group chat first.';
            msg.hidden = false;
            return;
        }
        const input = byId('ad_inline_folder_input');
        const entries = String(input.value ?? '')
            .split(',')
            .map(s => trimSlashes(s.trim()))
            .filter(Boolean);
        if (!entries.length) {
            wrap._adInlinePendingSlot = false;
            applyInlineFoldersOverride([], false);
            return;
        }

        const { baseFolder } = await fetchAllSpriteGroups(ch);
        const curOwn = normalizeFolderList(wrap._adInlineActiveFolders, MAX_REGISTERED_FOLDERS);
        const curEff = normalizeFolderList(wrap._adInlineEffectiveFolders, MAX_REGISTERED_FOLDERS);
        const lastEff = curEff[curEff.length - 1] || baseFolder || '';
        const curRoot = lastEff.split('/')[0];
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
            let nextFolders;
            if (wrap._adInlinePendingSlot) {
                nextFolders = normalizeFolderList([...curOwn, ...foundTargets], MAX_REGISTERED_FOLDERS);
            } else if (foundTargets.length > 1) {
                nextFolders = normalizeFolderList(foundTargets, MAX_REGISTERED_FOLDERS);
            } else if (curOwn.length <= 1) {
                nextFolders = [foundTargets[0]];
            } else if (curOwn.length < MAX_REGISTERED_FOLDERS) {
                nextFolders = normalizeFolderList([...curOwn, foundTargets[0]], MAX_REGISTERED_FOLDERS);
            } else {
                nextFolders = normalizeFolderList([...curOwn.slice(0, MAX_REGISTERED_FOLDERS - 1), foundTargets[0]], MAX_REGISTERED_FOLDERS);
            }
            wrap._adInlinePendingSlot = false;
            applyInlineFoldersOverride(nextFolders, true);
        }
        if (notFound.length) {
            msg.textContent = `Could not find images in "${notFound.join('", "')}".`;
            msg.hidden = false;
        }
    };

    byId('ad_inline_folder_apply').addEventListener('click', handleInlineFolderApply);
    byId('ad_inline_folder_input').addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); handleInlineFolderApply(); }
    });

    let previewSearchTimer = null;
    byId('ad_inline_preview_search').addEventListener('input', () => {
        clearTimeout(previewSearchTimer);
        previewSearchTimer = setTimeout(() => {
            renderInlinePreviewGrid(wrap, wrap._adInlineSprites || [], wrap._adInlineEffectiveFolders || []);
        }, 150);
    });

    byId('ad_inline_source').addEventListener('change', (e) => {
        const val = INLINE_SOURCES.includes(e.target.value) ? e.target.value : 'ai';
        getSettings().adInlineSource = val;
        saveSettings();
        syncInlineSourceVisibility(wrap);
        refreshInlinePrompt();
    });

    byId('ad_inline_chance').addEventListener('change', (e) => {
        const n = Math.min(100, Math.max(0, Math.round(Number(e.target.value))));
        const val = Number.isFinite(n) ? n : DEFAULTS.adInlineChance;
        getSettings().adInlineChance = val;
        e.target.value = String(val);
        saveSettings();
    });

    for (const [id, key] of [['ad_inline_w_phone', 'adInlineWidthPhone'], ['ad_inline_w_tablet', 'adInlineWidthTablet'], ['ad_inline_w_pc', 'adInlineWidthPc']]) {
        byId(id).addEventListener('change', (e) => {
            const n = Math.min(100, Math.max(10, Math.round(Number(e.target.value))));
            const s = getSettings();
            s[key] = Number.isFinite(n) ? n : DEFAULTS[key];
            e.target.value = String(s[key]);
            applyInlineWidth(s);
            saveSettings();
        });
    }

    byId('ad_inline_clear').addEventListener('click', () => { removeAllInlineImages(); });

    syncInlineControls();
    if (isEnabled()) refreshInlineFolders();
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
              <b>Jelly :: Inline Expressions</b>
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

    // Butter 와 연동할 브릿지 등록
    registerJellyBridge({
        getInlineTagLabel: (mes, availableLabels, ch = null) => {
            if (!isEnabled()) return '';
            const st = getSettings();
            if (st.adInlineSource !== 'ai') return '';
            if (ch && !sameFolderLists(getPrimaryFoldersSync(ch), getInlineActiveFoldersSync(ch))) return '';
            const found = parseInlineLabels(mes, availableLabels);
            return found.length ? found[found.length - 1] : '';
        },
        renderInlineTagsById,
        getFolderHints: () => {
            const st = getSettings();
            const folders = [];
            for (const val of Object.values(st.adInlineFolders || {})) {
                folders.push(...normalizeFolderList(val, MAX_REGISTERED_FOLDERS));
            }
            return {
                folders,
                savedSubfolders: st.savedSubfolders || [],
            };
        },
        onButterFoldersUpdated: () => {
            inlineLoadTried.clear();
            if (isEnabled()) {
                refreshInlineFolders();
                refreshInlinePrompt().then(renderAllInlineTags).catch((e) => console.error('[PB&J Jelly] inline refresh failed', e));
            }
        },
        onButterCharToggle: () => {
            const wrap = getPanelWrap();
            if (wrap) renderGroupMemberPicker(wrap);
            if (isEnabled()) {
                renderAllInlineTags();
                refreshInlinePrompt();
            }
        },
    });

    const ctx = getContext();
    const { eventSource, event_types } = ctx;

    mountSettingsPanel();

    const syncCharIfNeeded = () => {
        const key = getChatContextKey();
        if (key !== lastCharKey) {
            lastCharKey = key;
            syncInlineControls();
            refreshInlineFolders();
            return true;
        }
        return false;
    };

    if (isEnabled()) {
        syncCharIfNeeded();
        refreshInlinePrompt().then(renderAllInlineTags).catch((e) => console.error('[PB&J Jelly] inline refresh failed', e));
    }

    // 캐릭터 변경 감지 백업 폴링
    setInterval(() => {
        if (!isEnabled() || document.hidden) return;
        mountSettingsPanel();
        if (syncCharIfNeeded()) {
            refreshInlinePrompt().then(renderAllInlineTags).catch((e) => console.error('[PB&J Jelly] inline refresh failed', e));
        }
    }, 2000);

    // 새 AI 메시지 수신 시 API 인라인 분류 + 완성본 즉시 표시(preReveal)
    if (event_types?.MESSAGE_RECEIVED) {
        eventSource.on(event_types.MESSAGE_RECEIVED, (id) => {
            if (!isEnabled()) return;
            syncCharIfNeeded();

            const st = getSettings();
            const shared = getButterSharedOptions();
            const targetChat = getContext().chat;
            const targetMsg = targetChat?.[id];
            if (shared.skipSlash && isSlashMade(targetMsg)) return;
            const targetChar = resolveMessageChar(targetMsg);
            const isTargetChar = Boolean(targetChar && !isButterCharDisabled(targetChar));

            const hasInlineAlready = Boolean(targetMsg?.extra?.inline_label || /\[expr:/i.test(String(targetMsg?.mes || '')));
            const inlineChancePass = Boolean(st.adInlineSource !== 'ai' && !hasInlineAlready && rollInlineChance(st));
            if (!inlineChancePass || !isTargetChar) return;

            const shouldHold = Boolean(shared.preReveal);
            if (shouldHold) addMessageHold(id, 'jelly');

            let holdTimer = null;
            if (shouldHold) holdTimer = setTimeout(() => releaseMessageHold(id, 'jelly'), 6000);

            classifyInlineViaApi(id, true)
                .then((applyFn) => {
                    if (holdTimer) {
                        clearTimeout(holdTimer);
                        holdTimer = null;
                    }
                    requestAnimationFrame(() => {
                        if (isEnabled() && typeof applyFn === 'function') {
                            try { applyFn(); } catch (e) { console.error('[PB&J Jelly] apply error', e); }
                        }
                        if (shouldHold) {
                            requestAnimationFrame(() => releaseMessageHold(id, 'jelly'));
                        }
                    });
                })
                .catch((err) => {
                    console.error('[PB&J Jelly] classify error', err);
                    if (holdTimer) {
                        clearTimeout(holdTimer);
                        holdTimer = null;
                    }
                    if (shouldHold) releaseMessageHold(id, 'jelly');
                });
        });
    }

    // 생성 직전 인터셉터 (butterknife.js): 과거 [expr:...] 태그 제거 + 인라인 프롬프트 주입
    registerInterceptor(async (chat, _contextSize, _abort, type) => {
        if (!isEnabled()) return;
        if (Array.isArray(chat)) {
            for (const msg of chat) {
                if (typeof msg?.mes === 'string' && /\[expr:/i.test(msg.mes)) {
                    msg.mes = stripInlineTags(msg.mes);
                }
            }
        }
        if (type === 'quiet' || type === 'impersonate') {
            const c = getContext();
            if (typeof c.setExtensionPrompt === 'function') {
                c.setExtensionPrompt(INLINE_PROMPT_ID, '', 1, 0, false, 0);
            }
            return;
        }
        await refreshInlinePrompt(true);
    });

    if (event_types?.CHAT_CHANGED) {
        let chatChangeTimer = null;
        eventSource.on(event_types.CHAT_CHANGED, () => {
            if (!isEnabled()) return;
            clearMessageHolds('jelly');
            inlineLoadTried.clear();
            selectedGroupAvatar = null;
            syncCharIfNeeded();
            clearTimeout(chatChangeTimer);
            chatChangeTimer = setTimeout(() => {
                if (!isEnabled()) return;
                syncCharIfNeeded();
                refreshInlinePrompt().then(renderAllInlineTags).catch((e) => console.error('[PB&J Jelly] inline refresh failed', e));
            }, 50);
        });
    }

    if (event_types?.GROUP_UPDATED) {
        eventSource.on(event_types.GROUP_UPDATED, () => {
            if (!isEnabled()) return;
            syncCharIfNeeded();
            refreshInlineFolders();
        });
    }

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
                    renderInlineTagsById(id);
                }
            });
        }
    }

    // #chat: 새 메시지 추가 시 인라인 이미지 반영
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
            for (const el of addedMes) {
                const mesIdAttr = el.getAttribute('mesid');
                const mesId = mesIdAttr !== null ? Number(mesIdAttr) : NaN;
                if (Number.isFinite(mesId) && isMessageHeld(mesId)) {
                    el.classList.add('ad-holding');
                    continue;
                }
                if (!el.classList.contains('ad-holding')) renderInlineTagsInMes(el);
            }
        }).observe(chatEl, { childList: true });
    }

    // 모듈 on/off 스위치 즉시 반영
    document.addEventListener('pbj:toggle', (e) => {
        if (e.detail?.key !== KEY) return;
        if (e.detail.enabled) {
            lastCharKey = null;
            syncCharIfNeeded();
            refreshInlinePrompt().then(renderAllInlineTags).catch((err) => console.error('[PB&J Jelly] inline refresh failed', err));
        } else {
            clearMessageHolds('jelly');
            refreshInlinePrompt();
            renderAllInlineTags();
        }
    });
}
