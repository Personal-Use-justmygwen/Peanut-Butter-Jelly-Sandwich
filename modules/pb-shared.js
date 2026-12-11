// pb-shared.js - Peanut(얼터), Butter(감정표현), Jelly(인라인 감정표현)가 함께 쓰는 공통 유틸 & 브릿지
import { getContext } from '../../../../extensions.js';
import { oai_settings } from '../../../../openai.js';

export const CHAT_SAVE_DELAY_MS = 1000;
export const GENERATE_RAW_TIMEOUT_MS = 60000;
export const INLINE_TAG_RE = /\[expr:\s*([^\]\n]{1,60}?)\s*\]/gi;
export const MAX_REGISTERED_FOLDERS = 3;

export const DIRECT_PROVIDER_OPTIONS = `
    <option value="makersuite">Google AI Studio (MakerSuite)</option>
    <option value="vertexai">Google Vertex AI</option>
    <option value="openai">OpenAI</option>
    <option value="claude">Claude</option>
    <option value="openrouter">OpenRouter</option>
    <option value="deepseek">DeepSeek</option>`;

/* ---------- 문자열 / 경로 헬퍼 ---------- */

export function safeDecode(str) {
    if (typeof str !== 'string') return '';
    try { return decodeURIComponent(str); } catch { return str; }
}

export function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, (ch) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    ));
}

export const trimSlashes = (str) => str.replace(/^\/+|\/+$/g, '');
export const stripExtension = (name) => name.replace(/\.[^.]+$/, '');

export function safeFolderName(name) {
    if (typeof name !== 'string') return '';
    const trimmed = trimSlashes(name.trim());
    if (!trimmed) return '';
    if (trimmed.includes('..') || trimmed.includes('\\') || /[\x00-\x1f\x7f]/.test(trimmed)) return '';
    return trimmed;
}

// 외부 URL / 내부망 요청 차단: same-origin + /characters/ 경로만 허용
const safeAvatarPathCache = new Map();
export function safeAvatarPath(p) {
    if (typeof p !== 'string' || !p) return null;
    if (safeAvatarPathCache.has(p)) return safeAvatarPathCache.get(p);
    let result = null;
    try {
        const u = new URL(p, location.origin);
        if (u.origin === location.origin && u.pathname.startsWith('/characters/')) {
            result = u.pathname + u.search;
        }
    } catch {
        result = null;
    }
    if (safeAvatarPathCache.size >= 500) safeAvatarPathCache.clear();
    safeAvatarPathCache.set(p, result);
    return result;
}

// ST의 프사 확대 핸들러는 src의 마지막 '=' 뒤 문자열에 '/characters/'를 붙여 원본 경로를 만듦
// (?t=타임스탬프가 있으면 '/characters/타임스탬프'로 깨지므로 ?f=상대경로 형태로 변환)
const zoomSafePathCache = new Map();
export function toZoomSafePath(p) {
    if (typeof p !== 'string' || !p) return null;
    if (zoomSafePathCache.has(p)) return zoomSafePathCache.get(p);
    const safe = safeAvatarPath(p);
    const result = safe
        ? (() => {
            const clean = safe.split('?')[0];
            return `${clean}?f=${clean.slice('/characters/'.length)}`;
        })()
        : null;
    if (zoomSafePathCache.size >= 500) zoomSafePathCache.clear();
    zoomSafePathCache.set(p, result);
    return result;
}

export const fetchWithTimeout = (url, options = {}, timeoutMs = 30000) =>
    fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });

// 동시 네트워크 요청 수 제한 헬퍼 (대량 Promise.all 폭탄 방지)
export async function runWithConcurrency(items, worker, limit = 5) {
    const results = new Array(items.length);
    let idx = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (idx < items.length) {
            const cur = idx++;
            results[cur] = await worker(items[cur], cur);
        }
    });
    await Promise.all(runners);
    return results;
}

/* ---------- 캐릭터 / 채팅 헬퍼 ---------- */

export function isElVisible(el) {
    if (!el || !el.isConnected) return false;
    if (typeof el.checkVisibility === 'function') return el.checkVisibility();
    return el.offsetParent !== null;
}

export function curChar() {
    const ctx = getContext();
    if (ctx.groupId) return null;
    if (ctx.characterId === undefined || ctx.characterId === null) return null;
    const ch = ctx.characters?.[ctx.characterId];
    return ch ? { ch, id: ctx.characterId } : null;
}

export function isGroupChat() {
    return Boolean(getContext().groupId);
}

export function getCurrentGroup() {
    const ctx = getContext();
    if (!ctx.groupId || !Array.isArray(ctx.groups)) return null;
    return ctx.groups.find(g => g && g.id === ctx.groupId) || null;
}

let cachedCharsRef = null;
let cachedCharsLen = -1;
let cachedCharByAvatar = new Map();
let cachedCharByName = new Map();

function getCharMaps(chars) {
    if (chars === cachedCharsRef && chars.length === cachedCharsLen) {
        return { byAvatar: cachedCharByAvatar, byName: cachedCharByName };
    }
    const byAvatar = new Map();
    const byName = new Map();
    for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        if (!ch) continue;
        if (ch.avatar) byAvatar.set(ch.avatar, ch);
        if (ch.name && !byName.has(ch.name)) byName.set(ch.name, ch);
    }
    cachedCharsRef = chars;
    cachedCharsLen = chars.length;
    cachedCharByAvatar = byAvatar;
    cachedCharByName = byName;
    return { byAvatar, byName };
}

export function getGroupMembers() {
    const ctx = getContext();
    const group = getCurrentGroup();
    if (!group || !Array.isArray(group.members) || !Array.isArray(ctx.characters)) return [];
    const { byAvatar } = getCharMaps(ctx.characters);
    const members = [];
    const seen = new Set();
    for (const av of group.members) {
        if (!av || seen.has(av)) continue;
        const ch = byAvatar.get(av);
        if (ch) {
            seen.add(av);
            members.push(ch);
        }
    }
    return members;
}

function extractAvatarFromForceAvatar(forceAvatar) {
    if (typeof forceAvatar !== 'string' || !forceAvatar) return '';
    try {
        const u = new URL(forceAvatar, location.origin);
        const fileParam = u.searchParams.get('file');
        if (fileParam) return safeDecode(fileParam);
        const last = u.pathname.split('/').pop() || '';
        return safeDecode(last);
    } catch {
        return '';
    }
}

// 메시지 화자 캐릭터 반환 (1:1 채팅 및 그룹챗 공통)
export function resolveMessageChar(m) {
    if (!m || m.is_user) return null;
    const ctx = getContext();
    if (!ctx.groupId) {
        const c = curChar();
        return (c && isCharMessage(m, c.ch)) ? c.ch : null;
    }
    if (m.is_system && m.extra?.type) return null;
    const chars = Array.isArray(ctx.characters) ? ctx.characters : [];
    if (!chars.length) return null;

    const { byAvatar, byName } = getCharMaps(chars);

    if (m.original_avatar) {
        const found = byAvatar.get(m.original_avatar);
        if (found) return found;
    }
    if (m.force_avatar) {
        const fa = extractAvatarFromForceAvatar(m.force_avatar);
        if (fa) {
            const found = byAvatar.get(fa);
            if (found) return found;
        }
    }
    if (m.name) {
        const members = getGroupMembers();
        const inGroup = members.find(ch => ch.name === m.name);
        if (inGroup) return inGroup;
        const cached = byName.get(m.name);
        if (cached && cached.name === m.name) return cached;
        const anyChar = chars.find(ch => ch?.name === m.name);
        if (anyChar) return anyChar;
    }
    return null;
}

// 생성 시점(인터셉터 등)에 현재 발화 중인 캐릭터 반환 (1:1 및 그룹챗 공통)
export function getActiveSpeakingChar() {
    const ctx = getContext();
    if (ctx.characterId !== undefined && ctx.characterId !== null) {
        const ch = ctx.characters?.[ctx.characterId];
        if (ch) return ch;
    }
    return null;
}

// 유저 메시지는 제외. 숨김(is_system) 처리된 캐릭터 메시지는 포함하되 시스템 알림(extra.type)은 제외
export function isCharMessage(m, ch) {
    return Boolean(m && !m.is_user && (!m.is_system || (!m.extra?.type && (m.name === ch.name || m.original_avatar === ch.avatar))));
}

let chatSaveTimer = null;
export function saveChatSoon() {
    clearTimeout(chatSaveTimer);
    chatSaveTimer = setTimeout(() => {
        try { getContext().saveChat?.(); } catch (e) { console.error(e); }
    }, CHAT_SAVE_DELAY_MS);
}

/* ---------- 스프라이트 폴더 조회 & 캐시 ---------- */

export const spriteListCache = new Map(); // folderName -> sprites[]

// 이미지 이름 뒤에 붙은 번호를 떼어 같은 라벨로 묶음 (랜덤 선택 대상)
// 예) 이미지.jpg / 이미지-2.jpg / 이미지_2.jpg / 이미지.2.jpg / 이미지 2.jpg / 이미지2.jpg / 이미지(2).jpg → "이미지"
export function normalizeSpriteLabel(label) {
    const raw = String(label ?? '');
    const base = raw.replace(/[\s._-]*(?:\(\d+\)|\d+)$/, '').replace(/[\s._-]+$/, '');
    return base || raw;
}

export async function fetchFolderSprites(folderName, force = false) {
    const safe = safeFolderName(folderName);
    if (!safe) return [];
    if (!force && spriteListCache.has(safe)) return spriteListCache.get(safe);
    const ctx = getContext();
    try {
        const r = await fetchWithTimeout('/api/sprites/get?name=' + encodeURIComponent(safe), { headers: ctx.getRequestHeaders() }, 12000);
        if (r.ok) {
            const j = await r.json();
            if (Array.isArray(j)) {
                const list = j.map(sp => ({ ...sp, rawLabel: sp.label, label: normalizeSpriteLabel(sp.label) }));
                spriteListCache.set(safe, list);
                return list;
            }
        }
    } catch {
        // 네트워크 오류/타임아웃도 '이미지 없음'으로 취급
    }
    return [];
}

export function normalizeFolderList(val, max = MAX_REGISTERED_FOLDERS) {
    const raw = Array.isArray(val) ? val : (typeof val === 'string' && val.trim() ? [val] : []);
    const out = [];
    const seen = new Set();
    for (const item of raw) {
        const safe = safeFolderName(item);
        if (!safe || seen.has(safe)) continue;
        seen.add(safe);
        out.push(safe);
        if (out.length >= max) break;
    }
    return out;
}

export async function fetchMultiFolderSprites(folders, force = false) {
    const list = normalizeFolderList(folders, Infinity);
    if (!list.length) return [];
    const results = await Promise.all(list.map(async (folder) => {
        const sprites = await fetchFolderSprites(folder, force);
        return sprites.map(sp => ({ ...sp, folder }));
    }));
    return results.flat();
}

export function getMultiFolderSpritesSync(folders) {
    const list = normalizeFolderList(folders, Infinity);
    if (!list.length) return [];
    const out = [];
    for (const folder of list) {
        const sprites = spriteListCache.get(safeFolderName(folder)) || [];
        for (const sp of sprites) {
            out.push({ ...sp, folder });
        }
    }
    return out;
}

export function getBaseFolderCandidates(ch) {
    const ctx = getContext();
    const avatarBase = stripExtension(ch.avatar || '');
    const override = ctx.extensionSettings?.expressionOverrides?.find(e => e.name === avatarBase)?.path;
    const overrideRoot = override ? override.split('/')[0] : null;
    const nameLower = (ch.name || '').trim().toLowerCase();

    // 캐릭터 겉보기 이름(3글자 이상)이 포함된 다른 캐릭터/폴더 후보도 일부 탐색 (최대 10개)
    const related = [];
    if (nameLower.length >= 3 && Array.isArray(ctx.characters)) {
        for (const other of ctx.characters) {
            if (!other || related.length >= 10) break;
            const oName = (other.name || '').trim();
            const oBase = stripExtension(other.avatar || '');
            if (oName && oName.toLowerCase().includes(nameLower)) related.push(oName);
            if (oBase && oBase.toLowerCase().includes(nameLower)) related.push(oBase);
        }
    }

    return {
        override,
        roots: [...new Set([overrideRoot, ch.name, avatarBase, ...related].map(safeFolderName).filter(Boolean))],
    };
}

export async function findBaseFolder(ch) {
    const { override, roots } = getBaseFolderCandidates(ch);
    let baseFolder = roots[0] || ch.name || '';
    let rootSprites = [];

    if (roots.length) {
        const lists = await runWithConcurrency(roots, (r) => fetchFolderSprites(r));
        for (let i = 0; i < roots.length; i++) {
            if (lists[i]?.length) {
                baseFolder = roots[i];
                rootSprites = lists[i];
                break;
            }
        }
    }
    return { override, baseFolder, rootSprites };
}

/* ---------- 탭 바 스크롤 공용 헬퍼 ---------- */

export function bindWheelScroll($scroller) {
    $scroller.on('wheel', (e) => {
        const oe = e.originalEvent;
        const el = $scroller[0];
        if (!oe || !el || Math.abs(oe.deltaY) <= Math.abs(oe.deltaX)) return;
        const maxScroll = el.scrollWidth - el.clientWidth;
        if (maxScroll <= 0) return;
        const atStart = el.scrollLeft <= 0 && oe.deltaY < 0;
        const atEnd = el.scrollLeft >= maxScroll - 1 && oe.deltaY > 0;
        if (atStart || atEnd) return;
        el.scrollLeft += oe.deltaY;
        e.preventDefault();
    });
}

export function restoreTabScroll(scroller, prevScroll, scrollToEnd) {
    if (!scroller) return;
    if (scrollToEnd) {
        scroller.scrollLeft = scroller.scrollWidth;
        return;
    }
    scroller.scrollLeft = prevScroll;
    const active = scroller.querySelector('.alterdesc-active');
    if (!active) return;
    const left = active.offsetLeft;
    const right = left + active.offsetWidth;
    if (left < scroller.scrollLeft) scroller.scrollLeft = left;
    else if (right > scroller.scrollLeft + scroller.clientWidth) scroller.scrollLeft = right - scroller.clientWidth;
}

/* ---------- Peanut ↔ Butter ↔ Jelly 브릿지 ---------- */

let peanutBridge = null;
let butterBridge = null;
let jellyBridge = null;

export function registerPeanutBridge(bridge) {
    peanutBridge = bridge;
}

export function registerButterBridge(bridge) {
    butterBridge = bridge;
}

export function registerJellyBridge(bridge) {
    jellyBridge = bridge;
}

export function getPeanutSubfoldersAndSlots(ch = null) {
    return peanutBridge?.getSubfoldersAndSlots?.(ch) || { subfolders: [], slotNames: [] };
}

export function addPeanutSubfolder(saveKey) {
    peanutBridge?.addSubfolder?.(saveKey);
}

export function getButterActiveFolder(ch = null) {
    return butterBridge?.getActiveFolder?.(ch) || '';
}

export function getButterActiveFolders(ch = null) {
    if (typeof butterBridge?.getActiveFolders === 'function') {
        return normalizeFolderList(butterBridge.getActiveFolders(ch));
    }
    const single = getButterActiveFolder(ch);
    return single ? [single] : [];
}

export function isButterCharDisabled(ch = null) {
    return Boolean(butterBridge?.isCharDisabled?.(ch));
}

export function getButterSharedOptions() {
    return butterBridge?.getSharedOptions?.() || {
        allowMultiple: true,
        preReveal: true,
        skipSlash: false,
    };
}

export function getButterFolderHints() {
    return butterBridge?.getFolderHints?.() || { folders: [], savedSubfolders: [] };
}

export function getJellyInlineTagLabel(mes, availableLabels, ch = null) {
    return jellyBridge?.getInlineTagLabel?.(mes, availableLabels, ch) || '';
}

export function notifyJellyRenderById(msgId) {
    jellyBridge?.renderInlineTagsById?.(msgId);
}

export function notifyJellyFoldersUpdated() {
    jellyBridge?.onButterFoldersUpdated?.();
}

export function notifyJellyCharToggle() {
    jellyBridge?.onButterCharToggle?.();
}

/* ---------- 완성본 즉시 표시(ad-holding) 공용 코디네이터 ---------- */

const messageHolds = new Map(); // msgId -> Set<owner>

export function addMessageHold(msgId, owner) {
    let owners = messageHolds.get(msgId);
    if (!owners) {
        owners = new Set();
        messageHolds.set(msgId, owners);
    }
    owners.add(owner);
    const el = document.querySelector(`#chat .mes[mesid="${msgId}"]`);
    if (el) el.classList.add('ad-holding');
}

export function releaseMessageHold(msgId, owner) {
    const owners = messageHolds.get(msgId);
    if (owners) {
        owners.delete(owner);
        if (owners.size > 0) return;
        messageHolds.delete(msgId);
    }
    const el = document.querySelector(`#chat .mes[mesid="${msgId}"]`);
    if (el && el.classList.contains('ad-holding')) {
        const chatBox = document.getElementById('chat');
        const nearBottom = chatBox ? (chatBox.scrollHeight - chatBox.scrollTop - chatBox.clientHeight < 150) : false;
        el.classList.remove('ad-holding');
        if (nearBottom && chatBox) {
            requestAnimationFrame(() => { chatBox.scrollTop = chatBox.scrollHeight; });
        }
    }
}

export function clearMessageHolds(owner) {
    for (const [msgId, owners] of [...messageHolds.entries()]) {
        if (!owners.has(owner)) continue;
        releaseMessageHold(msgId, owner);
    }
}

export function isMessageHeld(msgId) {
    return Boolean(messageHolds.get(msgId)?.size);
}

export function isButterHolding(msgId) {
    return isMessageHeld(msgId) || Boolean(butterBridge?.isHolding?.(msgId));
}

export function defaultAvatarUrl(ch) {
    if (peanutBridge?.isHiResEnabled?.()) {
        const enc = encodeURIComponent(ch.avatar);
        return `/characters/${enc}?f=${enc}`;
    }
    return `/thumbnail?type=avatar&file=${encodeURIComponent(ch.avatar)}`;
}

let customImgEverApplied = false;
export function hasAppliedCustomImg() {
    return customImgEverApplied;
}

const imgAvatarMeta = new WeakMap();
export function getImgAvatarMeta(imgOrJq) {
    const el = imgOrJq instanceof Element ? imgOrJq : imgOrJq?.[0];
    return el ? (imgAvatarMeta.get(el) || null) : null;
}

export function setImgAvatar(imgOrJq, customPath, defaultSrc, charKey) {
    const el = imgOrJq instanceof Element ? imgOrJq : imgOrJq?.[0];
    if (!el) return;
    const meta = imgAvatarMeta.get(el);
    if (customPath) {
        customImgEverApplied = true;
        if (el.getAttribute('src') !== customPath) el.setAttribute('src', customPath);
        imgAvatarMeta.set(el, { applied: true, charKey });
    } else if (meta?.applied && meta.charKey === charKey) {
        if (el.getAttribute('src') !== defaultSrc) el.setAttribute('src', defaultSrc);
        meta.applied = false;
    }
}

export function applyMessageElementAvatar(mesEl, c, chat, defaultSrc = defaultAvatarUrl(c.ch)) {
    const idAttr = mesEl.getAttribute('mesid');
    if (idAttr === null) return;
    const m = chat[Number(idAttr)];
    if (!isCharMessage(m, c.ch)) return;

    // 우선순위: Butter 감정표현 프사 > Peanut 얼터 프사 > 기본 아바타
    let targetPath = butterBridge?.getExprAvatarPath?.(m, c.ch) || null;
    if (!targetPath) {
        targetPath = peanutBridge?.getAlterAvatarPath?.(m, c.ch) || null;
    }
    const imgEl = mesEl.querySelector('.avatar img');
    if (imgEl) setImgAvatar(imgEl, targetPath, defaultSrc, c.ch.avatar);
}

function applyGroupMessageElementAvatar(mesEl, chat) {
    const idAttr = mesEl.getAttribute('mesid');
    if (idAttr === null) return;
    const m = chat[Number(idAttr)];
    const ch = resolveMessageChar(m);
    if (!ch) return;

    // 우선순위: Butter 감정표현 프사 > Peanut 얼터 프사 > 기본 아바타
    let targetPath = butterBridge?.getExprAvatarPath?.(m, ch) || null;
    if (!targetPath) {
        targetPath = peanutBridge?.getAlterAvatarPath?.(m, ch) || null;
    }
    const imgEl = mesEl.querySelector('.avatar img');
    if (imgEl) setImgAvatar(imgEl, targetPath, defaultAvatarUrl(ch), ch.avatar);
}

export function applyMessageAvatarById(msgId) {
    const chat = getContext().chat;
    if (!chat) return;
    const mesEl = document.querySelector(`#chat .mes[mesid="${msgId}"]`);
    if (!mesEl) return;
    const c = curChar();
    if (c) {
        applyMessageElementAvatar(mesEl, c, chat);
    } else if (isGroupChat()) {
        applyGroupMessageElementAvatar(mesEl, chat);
    }
}

let fullAvatarScanRaf = 0;
let appliedMesInFrame = null;

function markAppliedInFrame(el) {
    if (!appliedMesInFrame) {
        appliedMesInFrame = new WeakSet();
        requestAnimationFrame(() => { appliedMesInFrame = null; });
    }
    appliedMesInFrame.add(el);
}

export function applyChatAvatars(targetMesEls = null) {
    if (targetMesEls) {
        const chat = getContext().chat;
        if (!chat) return;
        const c = curChar();
        if (c) {
            if (peanutBridge?.isStateStale?.(c.ch.avatar)) return;
            const defaultSrc = defaultAvatarUrl(c.ch);
            for (let i = 0; i < targetMesEls.length; i++) {
                const el = targetMesEls[i];
                if (appliedMesInFrame?.has(el)) continue;
                applyMessageElementAvatar(el, c, chat, defaultSrc);
                markAppliedInFrame(el);
            }
        } else if (isGroupChat()) {
            for (let i = 0; i < targetMesEls.length; i++) {
                const el = targetMesEls[i];
                if (appliedMesInFrame?.has(el)) continue;
                applyGroupMessageElementAvatar(el, chat);
                markAppliedInFrame(el);
            }
        }
        return;
    }

    // 전체 스캔은 같은 프레임 내 중복 호출(Peanut + Butter 동시 이벤트)을 rAF 1회로 병합
    if (fullAvatarScanRaf) return;
    fullAvatarScanRaf = requestAnimationFrame(() => {
        fullAvatarScanRaf = 0;
        const chat = getContext().chat;
        if (!chat) return;
        const c = curChar();
        const list = document.querySelectorAll('#chat .mes');
        if (c) {
            const defaultSrc = defaultAvatarUrl(c.ch);
            for (let i = 0; i < list.length; i++) {
                applyMessageElementAvatar(list[i], c, chat, defaultSrc);
            }
        } else if (isGroupChat()) {
            for (let i = 0; i < list.length; i++) {
                applyGroupMessageElementAvatar(list[i], chat);
            }
        }
    });
}

export async function fetchAllSpriteGroups(ch) {
    const { override, baseFolder, rootSprites } = await findBaseFolder(ch);
    const { subfolders: savedSubs, slotNames } = getPeanutSubfoldersAndSlots(ch);
    const subPaths = new Set();

    if (override && override.includes('/')) {
        subPaths.add(override);
    }
    for (const sub of [...savedSubs, ...slotNames]) {
        const clean = trimSlashes(sub);
        if (!clean) continue;
        if (clean.includes('/')) {
            subPaths.add(clean);
        } else {
            subPaths.add(`${baseFolder}/${clean}`);
            if (clean !== baseFolder) subPaths.add(clean);
        }
    }

    const subResults = await runWithConcurrency(
        [...subPaths],
        async (folderPath) => ({
            folder: folderPath,
            sprites: await fetchFolderSprites(folderPath),
        }),
    );

    const groups = [];
    if (rootSprites.length) {
        groups.push({ folder: baseFolder, sprites: rootSprites, isRoot: true });
    }
    for (const res of subResults) {
        if (res.sprites.length) {
            groups.push({ folder: res.folder, sprites: res.sprites, isRoot: false });
        }
    }
    return { baseFolder, groups };
}

/* ---------- Butter & Jelly 공용 분류 / 이미지 / 폴더 헬퍼 ---------- */

export function withTimeout(promise, ms, label = 'request') {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out (${ms}ms)`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// 슬래시 명령어로 만들어진 메시지 (/sendas, /comment, /sys 등) 판별. 유저 메시지는 제외
const SLASH_MODEL = 'slash command';
export function isSlashMade(msg) {
    return Boolean(msg) && !msg.is_user && Boolean(msg.extra)
        && (msg.extra.model === SLASH_MODEL || msg.extra.type === 'comment');
}

export const plainMessageText = (m) => String(m?.mes || '').replace(INLINE_TAG_RE, '').replace(/[*"]/g, '').trim();
export const uniqueLabels = (sprites) => [...new Set((sprites || []).map(sp => sp.label).filter(Boolean))];
export const formatLabels = (labels) => labels.map(l => `"${l}"`).join(', ');

export function fillSelect(el, options, selected) {
    el.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
    if (selected !== undefined) el.value = selected;
}

const preloadedUrls = new Set();
export function isImagePreloaded(src) {
    return Boolean(src) && preloadedUrls.has(src);
}

export function preloadImage(src, timeoutMs = 3000) {
    if (!src || preloadedUrls.has(src)) return Promise.resolve();
    return new Promise((resolve) => {
        let settled = false;
        const done = (ok = false) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (ok) {
                if (preloadedUrls.size >= 300) preloadedUrls.clear();
                preloadedUrls.add(src);
            }
            resolve();
        };
        const timer = setTimeout(() => done(false), timeoutMs);
        const img = new Image();
        const finishOk = () => (typeof img.decode === 'function' ? img.decode().catch(() => {}).finally(() => done(true)) : done(true));
        img.onload = finishOk;
        img.onerror = () => done(false);
        img.src = src;
        if (img.complete && img.naturalWidth > 0) finishOk();
    });
}

const PROVIDER_MODEL_FIELD = { makersuite: 'google_model' };
export function getProviderDefaultModel(source) {
    if (!oai_settings || !source) return '';
    const field = PROVIDER_MODEL_FIELD[source] || `${source}_model`;
    return String(oai_settings[field] || '');
}

export async function callDirectClassifierApi(sysPrompt, userText, { provider = 'makersuite', model: modelName = '' } = {}) {
    const source = provider || 'makersuite';
    const model = String(modelName ?? '').trim() || getProviderDefaultModel(source) || 'gemini-2.5-flash';

    const requestBody = {
        chat_completion_source: source,
        messages: [
            { role: 'system', content: sysPrompt },
            { role: 'user', content: userText },
        ],
        model,
        max_tokens: 512,
        temperature: 0,
        stream: false,
    };

    if (oai_settings) {
        if (source === 'vertexai') {
            requestBody.vertexai_auth_mode = oai_settings.vertexai_auth_mode;
            requestBody.vertexai_region = oai_settings.vertexai_region;
            requestBody.vertexai_express_project_id = oai_settings.vertexai_express_project_id;
        } else if (source === 'custom') {
            requestBody.custom_url = oai_settings.custom_url;
            requestBody.custom_include_body = oai_settings.custom_include_body;
            requestBody.custom_exclude_body = oai_settings.custom_exclude_body;
            requestBody.custom_include_headers = oai_settings.custom_include_headers;
        } else if (source === 'azure_openai') {
            requestBody.azure_base_url = oai_settings.azure_base_url;
            requestBody.azure_deployment_name = oai_settings.azure_deployment_name;
            requestBody.azure_api_version = oai_settings.azure_api_version;
        }
        if (oai_settings.reverse_proxy && ['openai', 'claude', 'makersuite', 'mistralai', 'deepseek', 'xai'].includes(source)) {
            requestBody.reverse_proxy = oai_settings.reverse_proxy;
            requestBody.proxy_password = oai_settings.proxy_password;
        }
    }

    const res = await fetchWithTimeout('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: getContext().getRequestHeaders(),
        body: JSON.stringify(requestBody),
    });
    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Direct API failed (${res.status}): ${errText}`);
    }
    const data = await res.json();
    const geminiParts = data?.candidates?.[0]?.content?.parts;
    const geminiText = Array.isArray(geminiParts)
        ? (geminiParts.filter(p => !p?.thought && typeof p?.text === 'string').map(p => p.text).join('') || geminiParts[0]?.text)
        : undefined;
    return (
        data?.choices?.[0]?.message?.content ??
        geminiText ??
        data?.content?.[0]?.text ??
        data?.text ??
        ''
    );
}

let allSpriteFoldersCache = null;
let discoverInFlight = null;

export function getCachedSpriteFolders() {
    return allSpriteFoldersCache || [];
}

export function upsertFolderCacheEntry(folderName, count) {
    const safe = safeFolderName(folderName);
    if (!safe || !Array.isArray(allSpriteFoldersCache)) return;
    const idx = allSpriteFoldersCache.findIndex(f => f.folder === safe);
    if (count > 0) {
        if (idx >= 0) allSpriteFoldersCache[idx].count = count;
        else {
            allSpriteFoldersCache.push({ folder: safe, count });
            allSpriteFoldersCache.sort((a, b) => a.folder.localeCompare(b.folder));
        }
    } else if (idx >= 0) {
        allSpriteFoldersCache.splice(idx, 1);
    }
}

export async function invalidateFolderCache(folderName) {
    const safe = safeFolderName(folderName);
    if (!safe) return;
    spriteListCache.delete(safe);
    const updated = await fetchFolderSprites(safe, true);
    upsertFolderCacheEntry(safe, updated.length);
}

const AUTO_SCAN_ALL_CHAR_LIMIT = 60;

export async function discoverAllSpriteFolders(force = false) {
    if (force) {
        spriteListCache.clear();
        allSpriteFoldersCache = null;
    }
    if (allSpriteFoldersCache && allSpriteFoldersCache.length > 0 && !force) return allSpriteFoldersCache;
    if (discoverInFlight && !force) return discoverInFlight;

    const ctx = getContext();
    const chars = Array.isArray(ctx.characters) ? ctx.characters : [];
    if (!chars.length) return [];

    discoverInFlight = (async () => {
        const candidates = new Set();
        const scanChars = (force || chars.length <= AUTO_SCAN_ALL_CHAR_LIMIT)
            ? chars
            : [curChar()?.ch, ...getGroupMembers()].filter(Boolean);

        for (const ch of scanChars) {
            if (!ch) continue;
            if (ch.name) candidates.add(ch.name.trim());
            if (ch.avatar) candidates.add(stripExtension(ch.avatar));
        }
        for (const ov of (ctx.extensionSettings?.expressionOverrides || [])) {
            if (ov?.path) {
                candidates.add(ov.path);
                if (ov.path.includes('/')) candidates.add(ov.path.split('/')[0]);
            }
        }
        const { folders, savedSubfolders } = getButterFolderHints();
        for (const f of folders) {
            if (f) {
                candidates.add(f);
                if (f.includes('/')) candidates.add(f.split('/')[0]);
            }
        }
        for (const sub of savedSubfolders) {
            if (sub) candidates.add(sub);
        }
        const jellyHints = jellyBridge?.getFolderHints?.() || { folders: [], savedSubfolders: [] };
        for (const f of (jellyHints.folders || [])) {
            if (f) {
                candidates.add(f);
                if (f.includes('/')) candidates.add(f.split('/')[0]);
            }
        }
        for (const sub of (jellyHints.savedSubfolders || [])) {
            if (sub) candidates.add(sub);
        }

        const results = await runWithConcurrency(
            [...candidates].map(safeFolderName).filter(Boolean),
            async (folder) => {
                const list = await fetchFolderSprites(folder);
                return { folder, count: list.length };
            },
        );

        allSpriteFoldersCache = results
            .filter(r => r.count > 0)
            .sort((a, b) => a.folder.localeCompare(b.folder));
        return allSpriteFoldersCache;
    })().finally(() => {
        discoverInFlight = null;
    });

    return discoverInFlight;
}

/* ---------- 스프라이트 미리보기 이름변경 / 삭제 모달 (Butter & Jelly 공용) ---------- */

export function spriteFileInfo(sprite) {
    const fileName = safeDecode((sprite.path || '').split('?')[0].split('/').pop() || '');
    const baseName = stripExtension(fileName) || sprite.label;
    const ext = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')) : '.png';
    return { fileName, baseName, ext };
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

export function openSpriteActionModal(folderName, sprite, onChanged = null) {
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
            onChanged?.();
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
