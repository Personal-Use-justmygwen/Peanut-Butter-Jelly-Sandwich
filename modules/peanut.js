// peanut.js - Peanut (캐릭터/페르소나 Alter Descriptions + Alter Avatar)
// 하는 일:
//   1) 캐릭터별 Alter Description 슬롯 전환 / 편집 / 카드 내보내기 보호
//   2) 페르소나별 Alter Description 슬롯 전환 / 편집
//   3) 슬롯별 Alter 프사(표정 스프라이트) 선택 및 채팅·카드·핫스왑 적용
//   4) 고화질 프사(원본 해상도) 옵션
// 설정 키: getAllSettings().peanut
// 의존: settings.js, pb-shared.js

import { getContext } from '../../../../extensions.js';
import { user_avatar } from '../../../../personas.js';
import { Popup, POPUP_TYPE, POPUP_RESULT } from '../../../../popup.js';
import { getAllSettings, saveSettings } from './settings.js';
import { registerInterceptor } from './butterknife.js';
import {
    applyChatAvatars,
    applyMessageAvatarById,
    bindWheelScroll,
    curChar,
    defaultAvatarUrl,
    escapeHtml,
    fetchAllSpriteGroups,
    fetchFolderSprites,
    getGroupMembers,
    getImgAvatarMeta,
    hasAppliedCustomImg,
    isButterHolding,
    isCharMessage,
    isElVisible,
    isGroupChat,
    registerPeanutBridge,
    resolveMessageChar,
    restoreTabScroll,
    safeAvatarPath,
    safeDecode,
    saveChatSoon,
    setImgAvatar,
    toZoomSafePath,
    trimSlashes,
} from './pb-shared.js';

const KEY = 'peanut';
const CARD_EXT_KEY = 'alter_descriptions'; // 기존 캐릭터 카드 저장 포맷 호환 유지
const UNSET_SENTINEL = '__@@UNSET@@__';
const EXPORT_BACKUP_KEY = 'alter_descriptions_export_backup';
const PERSIST_DEBOUNCE_MS = 250;
const TYPE_DEBOUNCE_MS = 600;

const DEFAULTS = {
    avatarMode: 'all',      // 'all' = 모든 메시지 | 'new' = 변경 시점부터
    applyToCard: true,      // 대표 카드 이미지 / 목록 / 핫스왑에도 적용
    hiResAvatar: false,     // 아바타 썸네일 대신 원본 고화질 이미지 사용
    exportAlters: false,    // 카드 내보내기 시 Alter 디스크립션 포함 여부
    personaAlters: {},      // { [personaAvatarId]: { active, slots } }
    groupAlters: {},        // { ["group:<id>"]: { [charAvatar]: number (slot index) } }
};

let normalizedRef = null;
function getSettings() {
    const pantry = getAllSettings();
    if (!pantry[KEY]) pantry[KEY] = {};
    const s = pantry[KEY];
    if (s === normalizedRef) return s;

    if (s.avatarMode !== 'all' && s.avatarMode !== 'new') s.avatarMode = DEFAULTS.avatarMode;
    for (const k of ['applyToCard', 'hiResAvatar', 'exportAlters']) {
        if (typeof s[k] !== 'boolean') s[k] = DEFAULTS[k];
    }
    if (!s.personaAlters || typeof s.personaAlters !== 'object') s.personaAlters = {};
    if (!s.groupAlters || typeof s.groupAlters !== 'object') s.groupAlters = {};

    normalizedRef = s;
    return s;
}

const isEnabled = () => !!getSettings().enabled;

/* ---------- 상태 ---------- */

let state = null;      // { active: number, slots: [{ name?, text, avatar: {label,path}|null }], subfolders?: string[] }
let stateKey = null;   // 현재 상태가 속한 캐릭터 avatar 파일명
let syncing = false;
let exporting = false;
let typeTimer = null;

// 페르소나 Alter Descriptions 상태
let pState = null;     // { active: number, slots: [{ name?, text }] }
let pKey = null;       // 현재 선택된 페르소나 avatarId
let pSyncing = false;
let pTypeTimer = null;

/* ---------- 백업 / 슬롯 정규화 ---------- */

function readExportBackup() {
    try {
        const raw = localStorage.getItem(EXPORT_BACKUP_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function saveExportBackup(avatar, json) {
    if (!avatar || typeof json !== 'string') return false;
    try {
        const map = readExportBackup();
        map[avatar] = json;
        localStorage.setItem(EXPORT_BACKUP_KEY, JSON.stringify(map));
        return true;
    } catch (e) {
        console.error('[PB&J Peanut] failed to write export backup', e);
        return false;
    }
}

function clearExportBackup(avatar) {
    if (!avatar) return;
    try {
        const map = readExportBackup();
        if (!(avatar in map)) return;
        delete map[avatar];
        if (Object.keys(map).length === 0) localStorage.removeItem(EXPORT_BACKUP_KEY);
        else localStorage.setItem(EXPORT_BACKUP_KEY, JSON.stringify(map));
    } catch (e) {
        console.error('[PB&J Peanut] failed to clear export backup', e);
    }
}

function sanitizeSlots(rawSlots, fallbackText, includeAvatar = true) {
    const clean = Array.isArray(rawSlots)
        ? rawSlots
            .filter(item => item && typeof item === 'object')
            .map((item) => {
                const slot = { ...item, text: typeof item.text === 'string' ? item.text : '' };
                if (includeAvatar && slot.avatar !== undefined && slot.avatar !== null && typeof slot.avatar !== 'object') {
                    slot.avatar = null;
                }
                return slot;
            })
        : [];
    if (!clean.length) {
        return [includeAvatar ? { text: fallbackText, avatar: null } : { name: '', text: fallbackText }];
    }
    return clean;
}

/* ---------- 캐릭터 상태 로드 / 저장 ---------- */

function loadState(ch) {
    const raw = ch.data?.extensions?.[CARD_EXT_KEY];
    let s = null;
    let restoredFromBackup = false;

    if (raw === UNSET_SENTINEL && ch.avatar) {
        const backupJson = readExportBackup()[ch.avatar];
        if (typeof backupJson === 'string') {
            try {
                const parsed = JSON.parse(backupJson);
                if (parsed && typeof parsed === 'object') {
                    s = parsed;
                    restoredFromBackup = true;
                }
            } catch { /* ignore */ }
        }
    } else if (typeof raw === 'string') {
        try { s = JSON.parse(raw); } catch { /* ignore */ }
    } else if (raw && typeof raw === 'object') {
        s = raw;
    }

    const fallbackText = ch.description ?? '';
    if (!s || typeof s !== 'object') {
        s = { active: 0, slots: [{ text: fallbackText, avatar: null }] };
    } else {
        s = { ...s, slots: sanitizeSlots(s.slots, fallbackText, true) };
    }
    if (!Number.isInteger(s.active) || s.active < 0 || s.active >= s.slots.length) s.active = 0;

    if (restoredFromBackup) {
        const snapCopy = JSON.parse(JSON.stringify(s));
        ch.description = snapCopy.slots[snapCopy.active]?.text ?? fallbackText;
        persistSnapshot(ch.avatar, snapCopy, true).then((ok) => {
            if (ok) {
                clearExportBackup(ch.avatar);
                toastr?.info?.('이전 내보내기 중 중단된 Alter 디스크립션을 백업에서 자동 복원했습니다.');
            }
        });
    } else {
        s.slots[s.active].text = ch.description ?? s.slots[s.active].text ?? '';
    }
    return s;
}

let persistChain = Promise.resolve();
const lastSavedJson = new Map();
const persistTimers = new Map();
const persistPending = new Map();

function applySnapToMemory(ch, text, json) {
    ch.description = text;
    ch.data = ch.data || {};
    ch.data.description = text;
    ch.data.extensions = ch.data.extensions || {};
    ch.data.extensions[CARD_EXT_KEY] = json;
}

function persistSnapshot(key, snap, force = false) {
    if (!key || !snap) return Promise.resolve(false);
    const ch = getContext().characters?.find(x => x?.avatar === key);
    if (!ch) return Promise.resolve(false);

    const text = snap.slots[snap.active]?.text ?? '';
    const json = JSON.stringify(snap);
    if (!force && lastSavedJson.get(key) === json && ch.description === text) {
        return Promise.resolve(true);
    }

    applySnapToMemory(ch, text, json);

    let ok = false;
    const job = persistChain
        .then(async () => {
            const res = await fetch('/api/characters/merge-attributes', {
                method: 'POST',
                headers: getContext().getRequestHeaders(),
                body: JSON.stringify({
                    avatar: key,
                    description: text,
                    data: { description: text, extensions: { [CARD_EXT_KEY]: json } },
                }),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            lastSavedJson.set(key, json);
            ok = true;
        })
        .catch((e) => {
            console.error('[PB&J Peanut] save failed', e);
            ok = false;
        });

    persistChain = job;
    return job.then(() => ok);
}

function flushPendingPersists(targetKey = null) {
    const keys = targetKey ? [targetKey] : [...persistPending.keys()];
    const jobs = [];
    for (const key of keys) {
        const timer = persistTimers.get(key);
        if (timer) {
            clearTimeout(timer);
            persistTimers.delete(key);
        }
        const entry = persistPending.get(key);
        if (entry) {
            persistPending.delete(key);
            jobs.push(persistSnapshot(key, entry.snap, false));
        }
    }
    return jobs.length ? Promise.all(jobs).then(res => res.every(Boolean)) : Promise.resolve(true);
}

function persist(force = false) {
    const key = stateKey;
    const snap = state;
    if (!key || !snap) return Promise.resolve(false);
    const ch = getContext().characters?.find(x => x?.avatar === key);
    if (!ch) return Promise.resolve(false);

    const text = snap.slots[snap.active]?.text ?? '';
    const json = JSON.stringify(snap);
    applySnapToMemory(ch, text, json);

    if (force) {
        const timer = persistTimers.get(key);
        if (timer) {
            clearTimeout(timer);
            persistTimers.delete(key);
        }
        persistPending.delete(key);
        return persistSnapshot(key, JSON.parse(json), true);
    }

    if (lastSavedJson.get(key) === json && ch.description === text) {
        return Promise.resolve(true);
    }

    persistPending.set(key, { snap: JSON.parse(json), json, text });
    const prevTimer = persistTimers.get(key);
    if (prevTimer) clearTimeout(prevTimer);
    persistTimers.set(key, setTimeout(() => {
        persistTimers.delete(key);
        const entry = persistPending.get(key);
        if (!entry) return;
        persistPending.delete(key);
        persistSnapshot(key, entry.snap, false);
    }, PERSIST_DEBOUNCE_MS));
    return persistChain;
}

/* ---------- 편집 대상 캐릭터 (1:1 채팅 + 그룹챗 멤버 카드 편집 공통) ---------- */

function editedChar() {
    const c = curChar();
    if (c) return c;
    if (!isGroupChat()) return null;
    const descEl = document.getElementById('description_textarea');
    if (!isElVisible(descEl)) return null;
    const ctx = getContext();
    const chars = Array.isArray(ctx.characters) ? ctx.characters : [];
    if (!chars.length) return null;
    const avatarVal = String(document.getElementById('avatar_url_pole')?.value || '').trim();
    if (avatarVal) {
        const id = chars.findIndex(ch => ch?.avatar === avatarVal);
        if (id !== -1) return { ch: chars[id], id };
    }
    if (ctx.characterId !== undefined && ctx.characterId !== null) {
        const ch = chars[ctx.characterId];
        if (ch) return { ch, id: ctx.characterId };
    }
    return null;
}

function getActiveTabIndex() {
    if (!state) return 0;
    if (isGroupChat() && stateKey) {
        const entry = getGroupAlterEntry(stateKey);
        if (Number.isInteger(entry?.slot) && entry.slot >= 0 && entry.slot < state.slots.length) {
            return entry.slot;
        }
    }
    return state.active;
}

function slotName(i) {
    if (!state || i === 0) return 'Original';
    return (state.slots[i]?.name || '').trim() || `Alter ${i}`;
}

function syncText() {
    if (!state || !stateKey) return;
    if (editedChar()?.ch.avatar !== stateKey) return;
    const idx = getActiveTabIndex();
    if (state.slots[idx]) {
        state.slots[idx].text = $('#description_textarea').val() ?? '';
    }
}

function setTextarea(text, triggerInput = true) {
    syncing = true;
    try {
        const $t = $('#description_textarea');
        $t.val(text);
        if (triggerInput) $t.trigger('input');
    } finally {
        syncing = false;
    }
}

/* ---------- 캐릭터 Alter 액션 ---------- */

function switchTo(n) {
    if (!state || n < 0 || n >= state.slots.length) return;
    const curIdx = getActiveTabIndex();
    if (n === curIdx) return;
    syncText();
    if (isGroupChat() && stateKey) {
        patchGroupAlterEntry(stateKey, { slot: n, text: null });
        setTextarea(state.slots[n].text ?? '', false);
    } else {
        state.active = n;
        setTextarea(state.slots[n].text ?? '', true);
    }
    persist();
    render();
    renderGroupAltersPanel();
    applyAvatars();
}

function addAlter() {
    if (!state) return;
    syncText();
    state.slots.push({ name: '', text: state.slots[0].text ?? '', avatar: null });
    const nextIdx = state.slots.length - 1;
    if (isGroupChat() && stateKey) {
        patchGroupAlterEntry(stateKey, { slot: nextIdx, text: null });
        setTextarea(state.slots[nextIdx].text ?? '', false);
    } else {
        state.active = nextIdx;
        setTextarea(state.slots[nextIdx].text ?? '', true);
    }
    persist();
    render(true);
    renderGroupAltersPanel();
    applyAvatars();
}

function deleteActive() {
    if (!state) return;
    const curIdx = getActiveTabIndex();
    if (curIdx === 0) return;
    if (!confirm(`"${slotName(curIdx)}" 을(를) 삭제할까요?`)) return;
    state.slots.splice(curIdx, 1);
    if (curIdx < state.active) state.active--;
    else if (curIdx === state.active) state.active = 0;
    if (isGroupChat() && stateKey) {
        patchGroupAlterEntry(stateKey, { slot: 0, text: null });
        setTextarea(state.slots[0].text ?? '', false);
    } else {
        setTextarea(state.slots[0].text ?? '', true);
    }
    persist();
    render();
    renderGroupAltersPanel();
    applyAvatars();
}

function setAvatar(avatar) {
    if (!state) return;
    const curIdx = getActiveTabIndex();
    state.slots[curIdx].avatar = avatar;
    if (isGroupChat() && stateKey) {
        patchGroupAlterEntry(stateKey, { avatar: null });
    }
    persist();
    render();
    renderGroupAltersPanel();
    applyAvatars();
}

/* ---------- 스프라이트 피커 모달 ---------- */

let pickerPopup = null;
let pickerBusy = false;

function closePicker() {
    const p = pickerPopup;
    pickerPopup = null;
    try { p?.complete(POPUP_RESULT.CANCELLED); } catch { /* 이미 닫힘 */ }
}

async function openPicker(isRefresh = false, groupOpts = null) {
    if (!isRefresh && pickerBusy) return;
    const isGroupTarget = Boolean(groupOpts?.ch);
    const c = isGroupTarget ? null : editedChar();
    const targetCh = isGroupTarget ? groupOpts.ch : c?.ch;
    if (!targetCh || (!isGroupTarget && !state)) return;

    pickerBusy = true;
    let baseFolder, groups;
    try {
        ({ baseFolder, groups } = await fetchAllSpriteGroups(targetCh));
    } finally {
        pickerBusy = false;
    }

    // 이미 열려 있으면 팝업은 그대로 두고 안쪽 내용만 갈아끼움 (깜빡임/스크롤 초기화 방지)
    const $existing = pickerPopup ? $('#alterdesc_picker') : $();
    if (pickerPopup && !$existing.length) closePicker();
    const $o = $(
        '<div id="alterdesc_picker" class="pbj-pn-popup">' +
        '  <h3 class="alterdesc-picker-title"></h3>' +
        '  <div class="alterdesc-sub-bar">' +
        '    <input type="text" class="text_pole alterdesc-sub-input">' +
        '    <button type="button" class="alterdesc-sub-btn">하위 폴더 추가</button>' +
        '  </div>' +
        '  <div class="alterdesc-sub-msg" style="display:none"></div>' +
        '  <div class="alterdesc-sub-chips"></div>' +
        '  <div class="alterdesc-sections"></div>' +
        '</div>',
    );
    $o.find('.alterdesc-picker-title').text(
        isGroupTarget
            ? `${targetCh.name} · 그룹챗 프사 선택 (표정 스프라이트)`
            : slotName(getActiveTabIndex()) + ' · 프사 선택 (표정 스프라이트)',
    );

    const $subInput = $o.find('.alterdesc-sub-input').attr('placeholder', `하위 폴더명 입력 (예: dress → ${baseFolder}/dress)`);
    const $subMsg = $o.find('.alterdesc-sub-msg');
    const $chips = $o.find('.alterdesc-sub-chips');
    const $sections = $o.find('.alterdesc-sections');

    if (isGroupTarget) {
        $o.find('.alterdesc-sub-bar, .alterdesc-sub-chips').remove();
    } else {
        const savedSubs = Array.isArray(state.subfolders) ? state.subfolders : [];
        for (const sub of savedSubs) {
            const $chip = $('<span class="alterdesc-chip"></span>').text(`📁 ${sub}`);
            const $x = $('<i class="fa-solid fa-xmark alterdesc-chip-del" title="목록에서 제거"></i>');
            $x.on('click', () => {
                state.subfolders = (state.subfolders || []).filter(s => s !== sub);
                persist();
                openPicker(true);
            });
            $chip.append($x);
            $chips.append($chip);
        }

        const addSubfolder = async () => {
            const raw = trimSlashes(String($subInput.val() ?? '').trim());
            if (!raw) return;
            const target = raw.includes('/') ? raw : `${baseFolder}/${raw}`;
            $subMsg.hide();
            const found = await fetchFolderSprites(target);
            if (!found.length) {
                $subMsg.text(`"${target}" 폴더에서 이미지를 찾지 못했어요. 폴더 이름을 확인해주세요.`).show();
                return;
            }
            state.subfolders = Array.isArray(state.subfolders) ? state.subfolders : [];
            if (!state.subfolders.includes(raw)) {
                state.subfolders.push(raw);
                persist();
            }
            openPicker(true);
        };

        $o.find('.alterdesc-sub-btn').on('click', addSubfolder);
        $subInput.on('keydown', (ev) => {
            if (ev.key === 'Enter') { ev.preventDefault(); addSubfolder(); }
        });
    }

    const handlePick = (val) => {
        if (isGroupTarget) groupOpts.onPick?.(val);
        else setAvatar(val);
    };

    const cell = (label, src, onPick) => {
        const $c = $('<div class="alterdesc-cell"><img loading="lazy"><span></span></div>');
        $c.find('img').attr('src', src);
        $c.find('span').text(label);
        $c.on('click', () => { onPick(); closePicker(); });
        return $c;
    };

    const $defaultGrid = $('<div class="alterdesc-grid"></div>');
    if (isGroupTarget && groupOpts.hasCustomAvatar) {
        $defaultGrid.append(cell('슬롯/카드 설정 따르기', groupOpts.slotAvatarSrc || defaultAvatarUrl(targetCh), () => handlePick(undefined)));
    }
    $defaultGrid.append(cell('기본 (카드 아바타)', `/thumbnail?type=avatar&file=${encodeURIComponent(targetCh.avatar)}`, () => handlePick(isGroupTarget ? '' : null)));

    const rootGroup = groups.find(g => g.isRoot);
    if (rootGroup) {
        for (const s of rootGroup.sprites) {
            $defaultGrid.append(cell(s.label, s.path, () => handlePick(isGroupTarget ? s.path : { label: s.label, path: s.path })));
        }
    }
    $sections.append($defaultGrid);

    for (const g of groups.filter(x => !x.isRoot)) {
        $sections.append($('<div class="alterdesc-section-title"></div>').text(`📁 ${g.folder}`));
        const $g = $('<div class="alterdesc-grid"></div>');
        for (const s of g.sprites) {
            $g.append(cell(s.label, s.path, () => handlePick(isGroupTarget ? s.path : { label: s.label, path: s.path })));
        }
        $sections.append($g);
    }

    if (!groups.length) {
        $o.append(
            $('<div class="alterdesc-picker-empty"></div>').text('스프라이트를 찾지 못했어요. 캐릭터 스프라이트 폴더에 이미지를 넣거나 위에서 하위 폴더명을 추가해주세요.'),
        );
    }

    if ($existing.length) {
        $existing.empty().append($o.children());
        return;
    }

    // 젤리와 동일한 ST 기본 팝업 사용 (모바일에서 상단 input 자동 포커스로 화면이 밀리지 않게 처리)
    pickerPopup = new Popup($o[0], POPUP_TYPE.TEXT, '', { okButton: '닫기', allowVerticalScrolling: true });
    const thisPopup = pickerPopup;
    requestAnimationFrame(() => {
        if (document.activeElement === $subInput[0]) $subInput[0].blur();
    });
    thisPopup.show().finally(() => {
        if (pickerPopup === thisPopup) pickerPopup = null;
    });
}

/* ---------- 탭 바 UI ---------- */

function renderTabBar({
    rowId,
    removeSelector,
    tabsId = '',
    scrollerId,
    targetSelector,
    slots,
    active,
    getSlotName,
    addTitle,
    onSwitch,
    onAdd,
    onRename,
    onDelete,
    createThumb = null,
    scrollToEnd = false,
}) {
    const prevScroll = $(`#${scrollerId}`).scrollLeft() || 0;
    $(removeSelector).remove();

    const $target = $(targetSelector);
    if (!$target.length || !Array.isArray(slots) || !slots.length) return;

    const $row = $(`<div id="${rowId}"></div>`);
    const tabsAttr = tabsId ? ` id="${tabsId}" class="alterdesc-tabs"` : ' class="alterdesc-tabs"';
    const $tabs = $(`<div${tabsAttr}><div id="${scrollerId}" class="alterdesc-scroller"></div></div>`);
    const $sc = $tabs.find(`#${scrollerId}`);

    const dot = (label, title, idx) => {
        const $b = $('<div class="alterdesc-dot"></div>').text(label).attr('title', title);
        if (idx === active) $b.addClass('alterdesc-active');
        $b.on('click', (e) => { e.preventDefault(); e.stopPropagation(); onSwitch(idx); });
        return $b;
    };

    $sc.append(dot('O', 'Original', 0));
    for (let i = 1; i < slots.length; i++) $sc.append(dot(String(i), getSlotName(i), i));

    bindWheelScroll($sc);

    const $add = $('<div class="alterdesc-dot alterdesc-add"><i class="fa-solid fa-plus"></i></div>').attr('title', addTitle);
    $add.on('click', (e) => { e.preventDefault(); e.stopPropagation(); onAdd(); });
    $tabs.append($add);
    $row.append($tabs);

    const slot = slots[active];
    const $info = $('<span class="alterdesc-info"></span>');
    const $thumb = createThumb ? createThumb(slot) : null;
    if ($thumb) $info.append($thumb);

    if (active === 0) {
        $info.append($('<span class="alterdesc-name"></span>').text('Original'));
    } else {
        $info.append($('<span class="alterdesc-name"></span>').text(getSlotName(active)));
        const $pen = $('<i class="fa-solid fa-pencil alterdesc-edit" title="이름 변경"></i>');
        $pen.on('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const $inp = $('<input type="text" class="text_pole alterdesc-name-input" maxlength="40">')
                .val(slot.name || '')
                .attr('placeholder', `Alter ${active}`);
            let done = false;
            const commit = (save) => {
                if (done) return;
                done = true;
                onRename(save ? String($inp.val() ?? '').trim() : null);
            };
            $inp.on('keydown', (ev) => {
                if (ev.key === 'Enter') { ev.preventDefault(); commit(true); }
                else if (ev.key === 'Escape') { commit(false); }
            }).on('blur', () => commit(true));
            $info.empty();
            if ($thumb) $info.append($thumb);
            $info.append($inp);
            $inp.trigger('focus').trigger('select');
        });
        $info.append($pen);
    }
    $row.append($info);

    if (active > 0) {
        const $del = $('<div class="alterdesc-dot alterdesc-del" title="이 Alter 삭제"><i class="fa-solid fa-trash-can"></i></div>');
        $del.on('click', (e) => { e.preventDefault(); e.stopPropagation(); onDelete(); });
        $row.append($del);
    }

    $target.before($row);

    requestAnimationFrame(() => restoreTabScroll(document.getElementById(scrollerId), prevScroll, scrollToEnd));
}

function render(scrollToEnd = false) {
    const c = editedChar();
    if (!c || !state) {
        $('#alterdesc_wrap, #alterdesc_row').remove();
        return;
    }

    const activeIdx = getActiveTabIndex();
    renderTabBar({
        rowId: 'alterdesc_row',
        removeSelector: '#alterdesc_wrap, #alterdesc_row',
        tabsId: 'alterdesc_tabs',
        scrollerId: 'alterdesc_scroller',
        targetSelector: '#description_textarea',
        slots: state.slots,
        active: activeIdx,
        getSlotName: slotName,
        addTitle: 'Alter 디스크립션 추가 (원본 복사)',
        onSwitch: switchTo,
        onAdd: addAlter,
        onRename: (newName) => {
            if (newName !== null) {
                state.slots[getActiveTabIndex()].name = newName;
                persist();
                renderGroupAltersPanel();
            }
            render();
        },
        onDelete: deleteActive,
        createThumb: (slot) => {
            const thumbSrc = safeAvatarPath(slot.avatar?.path) || `/thumbnail?type=avatar&file=${encodeURIComponent(c.ch.avatar)}`;
            const $thumb = $('<img class="alterdesc-thumb" title="Alter 프사 변경">').attr('src', thumbSrc);
            $thumb.on('click', (e) => { e.preventDefault(); e.stopPropagation(); openPicker(); });
            return $thumb;
        },
        scrollToEnd,
    });
}

/* ---------- Persona Alter Descriptions ---------- */

function curPersonaKey() {
    return user_avatar || $('#user_avatar_block .avatar_container.selected').attr('data-avatar-id') || null;
}

function loadPersonaState(key) {
    const all = getSettings().personaAlters;
    const raw = all[key];
    const currentText = getContext().powerUserSettings?.persona_descriptions?.[key]?.description
        ?? String($('#persona_description').val() ?? '');
    let s = raw && typeof raw === 'object'
        ? { ...raw, slots: sanitizeSlots(raw.slots, currentText, false) }
        : { active: 0, slots: [{ name: '', text: currentText }] };
    if (!Number.isInteger(s.active) || s.active < 0 || s.active >= s.slots.length) s.active = 0;
    s.slots[s.active].text = currentText;
    return s;
}

function persistPersona() {
    if (!pKey || !pState) return;
    getSettings().personaAlters[pKey] = pState;
    saveSettings();
}

function pSlotName(i) {
    if (!pState || i === 0) return 'Original';
    return (pState.slots[i]?.name || '').trim() || `Alter ${i}`;
}

function syncPersonaText() {
    if (!pState) return;
    pState.slots[pState.active].text = String($('#persona_description').val() ?? '');
}

function setPersonaTextarea(text) {
    pSyncing = true;
    try {
        const $t = $('#persona_description');
        $t.val(text);
        $t.trigger('input');
    } finally {
        pSyncing = false;
    }
}

function switchPersonaTo(n) {
    if (!pState || n === pState.active) return;
    syncPersonaText();
    pState.active = n;
    setPersonaTextarea(pState.slots[n].text ?? '');
    persistPersona();
    renderPersona();
}

function addPersonaAlter() {
    if (!pState) return;
    syncPersonaText();
    pState.slots.push({ name: '', text: pState.slots[0].text ?? '' });
    pState.active = pState.slots.length - 1;
    setPersonaTextarea(pState.slots[pState.active].text ?? '');
    persistPersona();
    renderPersona(true);
}

function deletePersonaActive() {
    if (!pState || pState.active === 0) return;
    if (!confirm(`"${pSlotName(pState.active)}" 을(를) 삭제할까요?`)) return;
    pState.slots.splice(pState.active, 1);
    pState.active = 0;
    setPersonaTextarea(pState.slots[0].text ?? '');
    persistPersona();
    renderPersona();
}

function renderPersona(scrollToEnd = false) {
    if (!pKey || !pState) {
        $('#alterdesc_persona_row').remove();
        return;
    }

    renderTabBar({
        rowId: 'alterdesc_persona_row',
        removeSelector: '#alterdesc_persona_row',
        scrollerId: 'alterdesc_persona_scroller',
        targetSelector: '#persona_description',
        slots: pState.slots,
        active: pState.active,
        getSlotName: pSlotName,
        addTitle: '페르소나 Alter 추가 (원본 복사)',
        onSwitch: switchPersonaTo,
        onAdd: addPersonaAlter,
        onRename: (newName) => {
            if (newName !== null) {
                pState.slots[pState.active].name = newName;
                persistPersona();
            }
            renderPersona();
        },
        onDelete: deletePersonaActive,
        scrollToEnd,
    });
}

function syncPersonaIfNeeded() {
    const key = curPersonaKey();
    if (key !== pKey) {
        pKey = key;
        pState = key ? loadPersonaState(key) : null;
        renderPersona();
        return true;
    }
    if (key && !$('#alterdesc_persona_row').length && $('#persona_description').length) {
        renderPersona();
    }
    return false;
}

/* ---------- "More..." 드롭다운 메뉴 ---------- */

function ensureMoreOption() {
    const $sel = $('#char-management-dropdown');
    if (!$sel.length) return;
    const has = $('#alterdesc_set_avatar').length > 0;
    const hasTarget = Boolean(editedChar());
    if (hasTarget && !has) {
        const $opt = $('<option id="alterdesc_set_avatar" value="alterdesc_set_avatar">Alter 프사 설정</option>');
        $sel.find('option').first().after($opt);
    } else if (!hasTarget && has) {
        $('#alterdesc_set_avatar').remove();
    }
}

/* ---------- 고화질 프사 ---------- */

const HR_ATTR = 'data-ad-hr-orig';
const hrChangeLog = new WeakMap();
const hrRetries = new WeakMap();
const HR_MAX_RETRY = 3;

function hiResUrl(src) {
    if (!src || !src.includes('/thumbnail')) return null;
    try {
        const u = new URL(src, location.origin);
        if (u.pathname !== '/thumbnail') return null;
        const type = u.searchParams.get('type');
        const file = u.searchParams.get('file');
        if (!file) return null;
        const enc = encodeURIComponent(file);
        if (type === 'avatar') return `/characters/${enc}?f=${enc}`;
        if (type === 'persona') return `/User Avatars/${enc}`;
    } catch { /* ignore */ }
    return null;
}

function hrApply(img, on) {
    if (!(img instanceof HTMLImageElement)) return;
    if (on) {
        const cur = img.getAttribute('src');
        if (!cur || !cur.includes('/thumbnail')) return;
        const hi = hiResUrl(cur);
        if (hi && cur !== hi) {
            const now = performance.now();
            const rec = hrChangeLog.get(img);
            if (rec && now - rec.ts < 1000) {
                if (rec.count >= 5) {
                    const tried = hrRetries.get(img) || 0;
                    if (!rec.retry && tried < HR_MAX_RETRY) {
                        hrRetries.set(img, tried + 1);
                        rec.retry = setTimeout(() => {
                            hrChangeLog.delete(img);
                            if (hrObs && img.isConnected) hrApply(img, true);
                        }, 300);
                    }
                    return;
                }
                rec.count++;
            } else {
                hrChangeLog.set(img, { count: 1, ts: now });
            }
            img.decoding = 'async';
            img.setAttribute(HR_ATTR, cur);
            img.setAttribute('src', hi);
        }
    } else {
        const orig = img.getAttribute(HR_ATTR);
        if (orig) {
            img.removeAttribute(HR_ATTR);
            img.setAttribute('src', orig);
        }
    }
}

let hrObs = null;
function setHiRes(on) {
    if (hrObs) { hrObs.disconnect(); hrObs = null; }
    const allImgs = document.getElementsByTagName('img');
    for (let i = 0; i < allImgs.length; i++) hrApply(allImgs[i], on);
    if (!on) return;
    hrObs = new MutationObserver((muts) => {
        for (let i = 0; i < muts.length; i++) {
            const m = muts[i];
            if (m.target instanceof Element && m.target.closest('.mes_text')) continue;
            if (m.type === 'attributes') {
                if (m.target.tagName === 'IMG') hrApply(m.target, true);
            } else {
                const added = m.addedNodes;
                for (let j = 0; j < added.length; j++) {
                    const n = added[j];
                    if (n.nodeType !== 1) continue;
                    if (n.tagName === 'IMG') {
                        hrApply(n, true);
                    } else if (n.childElementCount > 0) {
                        const imgs = n.getElementsByTagName('img');
                        for (let k = 0; k < imgs.length; k++) hrApply(imgs[k], true);
                    }
                }
            }
        }
    });
    hrObs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
}

/* ---------- 그룹챗 멤버별 Alter 오버라이드 (group:<id> 기준) ---------- */

const charAlterCache = new Map();
function readCharAlterData(ch) {
    if (!ch) return null;
    if (ch.avatar === stateKey && state) return state;
    const raw = ch.data?.extensions?.[CARD_EXT_KEY];
    if (!raw) return null;
    if (typeof raw === 'string') {
        const cached = ch.avatar ? charAlterCache.get(ch.avatar) : null;
        if (cached && cached.raw === raw) return cached.data;
        let data = null;
        try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && Array.isArray(parsed.slots) && parsed.slots.length) {
                data = parsed;
            }
        } catch { /* ignore */ }
        if (ch.avatar) charAlterCache.set(ch.avatar, { raw, data });
        return data;
    }
    if (typeof raw === 'object' && Array.isArray(raw.slots) && raw.slots.length) {
        return raw;
    }
    return null;
}

function slotLabelOf(data, i) {
    if (i === 0) return 'Original';
    return (data?.slots?.[i]?.name || '').trim() || `Alter ${i}`;
}

function getGroupKey(groupId = getContext().groupId) {
    return groupId ? `group:${groupId}` : null;
}

function getGroupAlterEntry(charAvatar, groupId = getContext().groupId) {
    const gk = getGroupKey(groupId);
    if (!gk || !charAvatar) return null;
    const raw = getSettings().groupAlters[gk]?.[charAvatar];
    if (Number.isInteger(raw) && raw >= 0) return { slot: raw };
    if (raw && typeof raw === 'object') {
        const out = {};
        if (Number.isInteger(raw.slot) && raw.slot >= 0) out.slot = raw.slot;
        if (typeof raw.text === 'string') out.text = raw.text;
        if (typeof raw.avatar === 'string') out.avatar = raw.avatar;
        return Object.keys(out).length ? out : null;
    }
    return null;
}

function patchGroupAlterEntry(charAvatar, patch, groupId = getContext().groupId) {
    const gk = getGroupKey(groupId);
    if (!gk || !charAvatar) return;
    const cur = getGroupAlterEntry(charAvatar, groupId) || {};
    const next = { ...cur };
    for (const [k, v] of Object.entries(patch)) {
        if (v === undefined || v === null) delete next[k];
        else next[k] = v;
    }
    const map = getSettings().groupAlters;
    if (!Object.keys(next).length) {
        if (map[gk]) {
            delete map[gk][charAvatar];
            if (!Object.keys(map[gk]).length) delete map[gk];
        }
    } else {
        if (!map[gk] || typeof map[gk] !== 'object') map[gk] = {};
        map[gk][charAvatar] = next;
    }
    saveSettings();
}

function getEffectiveGroupSlot(ch, groupId = getContext().groupId) {
    const data = readCharAlterData(ch);
    const entry = getGroupAlterEntry(ch.avatar, groupId);
    const hasSlots = Boolean(data && Array.isArray(data.slots) && data.slots.length);
    const cardActive = hasSlots && Number.isInteger(data.active) && data.active >= 0 && data.active < data.slots.length
        ? data.active
        : 0;
    const hasSlotOverride = hasSlots && Number.isInteger(entry?.slot) && entry.slot >= 0 && entry.slot < data.slots.length;
    const index = hasSlotOverride ? entry.slot : cardActive;
    const slot = hasSlots ? data.slots[index] : null;
    const hasCustomText = typeof entry?.text === 'string';
    const hasCustomAvatar = typeof entry?.avatar === 'string';
    const slotAvatarPath = slot?.avatar?.path || null;
    const avatarPath = hasCustomAvatar ? (entry.avatar || null) : slotAvatarPath;
    const text = hasCustomText ? entry.text : (slot?.text ?? ch.description ?? '');
    return {
        index,
        slot,
        isSlotOverride: hasSlotOverride,
        hasCustomText,
        hasCustomAvatar,
        hasDescOverride: hasCustomText || hasSlotOverride,
        cardActive,
        data: hasSlots ? data : null,
        slotAvatarPath,
        avatarPath,
        text,
    };
}

// 생성 직전(인터셉터)에 그룹 오버라이드가 지정된 멤버의 description 을 메모리에서만 임시 교체하고,
// 생성 종료/중단/채팅 전환 시 원복한다 (1:1 캐릭터 카드는 건드리지 않음).
const activeGroupDescOverrides = new Map(); // avatar -> { ch, origDesc, origDataDesc }

function applyGroupDescOverrides() {
    if (!isEnabled() || !isGroupChat()) return;
    const groupId = getContext().groupId;
    const members = getGroupMembers();
    for (const ch of members) {
        const eff = getEffectiveGroupSlot(ch, groupId);
        if (!eff || !eff.hasDescOverride) continue;
        if (!activeGroupDescOverrides.has(ch.avatar)) {
            activeGroupDescOverrides.set(ch.avatar, {
                ch,
                origDesc: ch.description,
                origDataDesc: ch.data?.description,
            });
        }
        ch.description = eff.text;
        if (ch.data) ch.data.description = eff.text;
    }
}

function restoreGroupDescOverrides() {
    if (!activeGroupDescOverrides.size) return;
    for (const { ch, origDesc, origDataDesc } of activeGroupDescOverrides.values()) {
        ch.description = origDesc;
        if (ch.data && origDataDesc !== undefined) ch.data.description = origDataDesc;
    }
    activeGroupDescOverrides.clear();
}

/* ---------- 아바타 적용 (카드 / 핫스왑 / 프리뷰 / 채팅) ---------- */

function stampMessage(id, overwrite) {
    if (getSettings().avatarMode !== 'new') return;
    const chat = getContext().chat;
    const m = chat?.[id];
    if (!m) return;
    let p = null;
    const c = curChar();
    if (c) {
        if (!state || !isCharMessage(m, c.ch)) return;
        p = state.slots[state.active]?.avatar?.path || null;
    } else if (isGroupChat()) {
        const ch = resolveMessageChar(m);
        if (!ch) return;
        p = getEffectiveGroupSlot(ch)?.avatarPath || null;
    } else {
        return;
    }
    m.extra = m.extra || {};
    if (!overwrite && m.extra.alter_avatar !== undefined) return;
    if (p) m.extra.alter_avatar = p;
    else delete m.extra.alter_avatar;
    applyMessageAvatarById(id);
    saveChatSoon();
}

function getCharAlterPath(ch) {
    const data = readCharAlterData(ch);
    if (!data || !Array.isArray(data.slots)) return null;
    return toZoomSafePath(data.slots[data.active]?.avatar?.path);
}

let cachedCharsRef = null;
let cachedCharsLen = -1;
let cachedByAvatar = new Map();

function getCharByAvatarMap(chars) {
    if (chars === cachedCharsRef && chars.length === cachedCharsLen) {
        return cachedByAvatar;
    }
    const map = new Map();
    for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        if (ch?.avatar) map.set(ch.avatar, ch);
    }
    cachedCharsRef = chars;
    cachedCharsLen = chars.length;
    cachedByAvatar = map;
    return map;
}

function pickIn(roots, selector) {
    if (!roots) return $(selector);
    const out = [];
    for (const r of roots) {
        if (!(r instanceof Element) || !r.isConnected) continue;
        if (r.matches(selector)) out.push(r);
        for (const el of r.querySelectorAll(selector)) out.push(el);
    }
    return $(out);
}

function applyCardListAvatars(roots = null) {
    const ctx = getContext();
    const chars = ctx.characters;
    if (!Array.isArray(chars) || !chars.length) return;

    const applyToCard = isEnabled() && getSettings().applyToCard;
    if (!hasAppliedCustomImg() && !(applyToCard && chars.some(getCharAlterPath))) return;

    const byAvatar = getCharByAvatarMap(chars);

    const resolveChar = ($el, $img) => {
        const cachedKey = getImgAvatarMeta($img)?.charKey;
        if (cachedKey && byAvatar.has(cachedKey)) return byAvatar.get(cachedKey);

        const $holder = $el.closest('[data-chid],[chid]');
        const idAttr = $el.attr('data-chid') ?? $el.attr('chid') ?? $holder.attr('data-chid') ?? $holder.attr('chid');
        if (idAttr !== undefined && idAttr !== '') {
            const ch = chars[Number(idAttr)];
            if (ch) return ch;
        }

        const avAttr = $el.attr('data-avatar') ?? $el.closest('[data-avatar]').attr('data-avatar');
        if (avAttr && byAvatar.has(avAttr)) return byAvatar.get(avAttr);

        const src = $img.attr('src') || '';
        const eq = src.lastIndexOf('=');
        if (eq !== -1) {
            const decoded = safeDecode(src.slice(eq + 1));
            if (byAvatar.has(decoded)) return byAvatar.get(decoded);
        }
        return null;
    };

    const updateCardImg = ($img, ch) => {
        const p = applyToCard ? getCharAlterPath(ch) : null;
        const meta = getImgAvatarMeta($img);
        if (p) {
            setImgAvatar($img, p, null, ch.avatar);
        } else if (meta?.applied && meta.charKey === ch.avatar) {
            setImgAvatar($img, null, defaultAvatarUrl(ch), ch.avatar);
        }
    };

    pickIn(roots, '#rm_print_characters_block .character_select').each(function () {
        const $el = $(this);
        const $img = $el.find('.avatar img').first();
        if (!$img.length) return;
        const ch = resolveChar($el, $img);
        if (!ch) return;
        updateCardImg($img, ch);
    });

    pickIn(roots, '#HotSwapWrapper .hotswap img').each(function () {
        const $img = $(this);
        const ch = resolveChar($img.parent(), $img);
        if (!ch) return;
        updateCardImg($img, ch);
    });
}

function syncStateIfNeeded() {
    const c = editedChar();
    const key = c ? c.ch.avatar : null;
    if (key !== stateKey) {
        restoreGroupDescOverrides();
        if (stateKey) flushPendingPersists(stateKey);
        state = c ? loadState(c.ch) : null;
        stateKey = key;
        if (state && isGroupChat()) {
            const activeIdx = getActiveTabIndex();
            if (activeIdx !== state.active) {
                setTextarea(state.slots[activeIdx]?.text ?? '', false);
            }
        }
        render();
        return true;
    }
    return false;
}

let previewObs = null;
const previewLoopGuard = { count: 0, ts: 0 };

function applyPreviewAvatar() {
    const c = editedChar();
    if (!c || !state) return;
    const previewEl = document.getElementById('avatar_load_preview');
    if (!previewEl) return;

    const settings = getSettings();
    const alterPath = isGroupChat()
        ? toZoomSafePath(getEffectiveGroupSlot(c.ch)?.avatarPath)
        : toZoomSafePath(state.slots[state.active]?.avatar?.path);
    const cardPath = (isEnabled() && settings.applyToCard) ? alterPath : null;
    const defaultSrc = defaultAvatarUrl(c.ch);

    setImgAvatar($(previewEl), cardPath, defaultSrc, c.ch.avatar);
    previewObs?.takeRecords();
}

function applyAvatars({ includeCardList = true } = {}) {
    syncStateIfNeeded();
    if (includeCardList) applyCardListAvatars();

    if (editedChar() && state) {
        applyPreviewAvatar();
    }
    if ((curChar() && state) || isGroupChat()) {
        applyChatAvatars();
    }
}

/* ---------- 설정 패널 UI (#pbj-panel-peanut) ---------- */

const BOXES_HTML = `
  <fieldset class="pbj-box" id="pbj_pn_group_box" hidden>
    <legend><i class="fa-solid fa-users"></i>Group Chat Alters</legend>
    <small class="pbj-desc">Choose which Alter each member uses in this group chat. Applies to this group only without changing 1:1 character cards.</small>
    <div id="pbj_pn_group_list" class="pbj-pn-group-list"></div>
  </fieldset>

  <fieldset class="pbj-box">
    <legend><i class="fa-solid fa-user-pen"></i>Alter Avatar</legend>

    <div class="pbj-item">
      <div class="pbj-head pbj-head-row">
        <span>Avatar scope</span>
        <button type="button" class="pbj-reset pbj-edit-btn" id="pbj_pn_avatar_info_btn"
                title="How Alter avatars work" aria-label="How Alter avatars work" aria-expanded="false">
          <i class="fa-solid fa-circle-info"></i>
        </button>
      </div>
      <small class="pbj-desc" id="pbj_pn_avatar_info" hidden>Each Alter slot pairs a description with an avatar, so switching tabs updates both together. Priority: Butter expression &gt; Group avatar override &gt; Slot Alter avatar &gt; Default card avatar.</small>
      <label class="pbj-radio">
        <input type="radio" name="pbj_pn_avatar_mode" value="all">
        <span>
          <span class="pbj-radio-title">Apply to all messages</span>
          <small class="pbj-desc">Switching the Alter tab or avatar updates every AI message in the current chat at once.</small>
        </span>
      </label>
      <label class="pbj-radio">
        <input type="radio" name="pbj_pn_avatar_mode" value="new">
        <span>
          <span class="pbj-radio-title">Apply from this point on</span>
          <small class="pbj-desc">Earlier messages keep the avatar they had; only new AI messages use the new avatar.</small>
        </span>
      </label>
    </div>

    <div class="pbj-item">
      <div class="pbj-opt pbj-opt-row">
        <label class="pbj-opt-main" for="pbj_pn_apply_card">
          <span class="pbj-opt-title">Apply to character list</span>
        </label>
        <span class="pbj-head-btns">
          <button type="button" class="pbj-reset pbj-edit-btn" id="pbj_pn_apply_card_info_btn"
                  title="Show description" aria-label="Show description" aria-expanded="false">
            <i class="fa-solid fa-circle-info"></i>
          </button>
          <label class="pbj-switch" for="pbj_pn_apply_card">
            <input type="checkbox" id="pbj_pn_apply_card"><span class="pbj-slider"></span>
          </label>
        </span>
      </div>
      <small class="pbj-desc" id="pbj_pn_apply_card_info" hidden>Also shows the Alter avatar in the right-hand character panel, the character list, and the top favorites bar (HotSwap).</small>
    </div>

    <div class="pbj-item">
      <div class="pbj-opt pbj-opt-row">
        <label class="pbj-opt-main" for="pbj_pn_hires_avatar">
          <span class="pbj-opt-title">High-res avatars</span>
        </label>
        <span class="pbj-head-btns">
          <button type="button" class="pbj-reset pbj-edit-btn" id="pbj_pn_hires_avatar_info_btn"
                  title="Show description" aria-label="Show description" aria-expanded="false">
            <i class="fa-solid fa-circle-info"></i>
          </button>
          <label class="pbj-switch" for="pbj_pn_hires_avatar">
            <input type="checkbox" id="pbj_pn_hires_avatar"><span class="pbj-slider"></span>
          </label>
        </span>
      </div>
      <small class="pbj-desc" id="pbj_pn_hires_avatar_info" hidden>Loads character and persona avatars as the original full-resolution image instead of a compressed thumbnail. Not needed if you already set <code>thumbnails.enabled: false</code> in the server's <code>config.yaml</code>. If you're comfortable editing <code>config.yaml</code>, using that option is recommended over enabling this toggle.</small>
    </div>
  </fieldset>

  <fieldset class="pbj-box">
    <legend><i class="fa-solid fa-file-export"></i>Alter Descriptions</legend>

    <div class="pbj-item">
      <div class="pbj-opt pbj-opt-row">
        <label class="pbj-opt-main" for="pbj_pn_export_alters">
          <span class="pbj-opt-title">Include Alter Descriptions when exporting a card</span>
        </label>
        <span class="pbj-head-btns">
          <button type="button" class="pbj-reset pbj-edit-btn" id="pbj_pn_export_info_btn"
                  title="Show details" aria-label="Show details" aria-expanded="false">
            <i class="fa-solid fa-circle-info"></i>
          </button>
          <label class="pbj-switch" for="pbj_pn_export_alters">
            <input type="checkbox" id="pbj_pn_export_alters"><span class="pbj-slider"></span>
          </label>
        </span>
      </div>
      <small class="pbj-desc" id="pbj_pn_export_info" hidden>The card’s main description is always exported as the Original. When this is on, your Alter Descriptions are saved in the card as well, but they only work for users who have PB&amp;J Sandwich installed.</small>
    </div>
  </fieldset>
`;

function bindPanel(wrap) {
    const byId = (id) => wrap.querySelector(`#${id}`);
    const settings = getSettings();

    const bindReveal = (btnId, targetId) => {
        const btn = byId(btnId);
        const target = byId(targetId);
        if (!btn || !target) return;
        btn.addEventListener('click', () => {
            const open = target.hidden;
            target.hidden = !open;
            btn.setAttribute('aria-expanded', String(open));
            btn.classList.toggle('pbj-active', open);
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

    for (const r of wrap.querySelectorAll('input[name="pbj_pn_avatar_mode"]')) {
        r.checked = r.value === settings.avatarMode;
        r.addEventListener('change', () => {
            if (!r.checked) return;
            getSettings().avatarMode = r.value === 'new' ? 'new' : 'all';
            saveSettings();
            applyAvatars();
        });
    }

    bindReveal('pbj_pn_avatar_info_btn', 'pbj_pn_avatar_info');

    bindToggle('pbj_pn_apply_card', 'applyToCard', () => applyAvatars());
    bindReveal('pbj_pn_apply_card_info_btn', 'pbj_pn_apply_card_info');

    bindToggle('pbj_pn_hires_avatar', 'hiResAvatar', () => {
        setHiRes(getSettings().hiResAvatar);
        applyAvatars();
    });
    bindReveal('pbj_pn_hires_avatar_info_btn', 'pbj_pn_hires_avatar_info');

    bindToggle('pbj_pn_export_alters', 'exportAlters');
    bindReveal('pbj_pn_export_info_btn', 'pbj_pn_export_info');

    renderGroupAltersPanel(wrap);
}

let lastGroupPanelSig = '';
function getGroupPanelSig() {
    const ctx = getContext();
    if (!ctx.groupId) return '';
    const members = getGroupMembers();
    return `group:${ctx.groupId}|${members.map(m => `${m.avatar}:${m.data?.extensions?.[CARD_EXT_KEY] ? 1 : 0}`).join(',')}`;
}

async function openGroupDescEditor(ch, groupId) {
    const eff = getEffectiveGroupSlot(ch, groupId);
    const wrap = document.createElement('div');
    wrap.className = 'pbj-pn-group-desc-popup';

    const title = document.createElement('h3');
    title.className = 'alterdesc-picker-title';
    title.textContent = `${ch.name} · Group Description`;

    const hint = document.createElement('small');
    hint.className = 'pbj-desc';
    hint.textContent = 'Overrides this member’s description only in this group chat. The 1:1 character card is not modified.';

    const ta = document.createElement('textarea');
    ta.className = 'text_pole pbj-pn-group-desc-ta';
    ta.rows = 10;
    ta.value = eff.text;

    wrap.append(title, hint, ta);

    const customButtons = [];
    if (eff.hasCustomText) {
        customButtons.push({
            text: 'Reset to card',
            result: POPUP_RESULT.CUSTOM1,
            action: () => {},
        });
    }

    const popup = new Popup(wrap, POPUP_TYPE.CONFIRM, '', {
        okButton: 'Save',
        cancelButton: 'Cancel',
        wide: true,
        large: true,
        customButtons,
    });
    const res = await popup.show();
    if (res === POPUP_RESULT.AFFIRMATIVE) {
        patchGroupAlterEntry(ch.avatar, { text: ta.value }, groupId);
        renderGroupAltersPanel();
    } else if (res === POPUP_RESULT.CUSTOM1) {
        patchGroupAlterEntry(ch.avatar, { text: null }, groupId);
        renderGroupAltersPanel();
    }
}

function renderGroupAltersPanel(wrap = document.getElementById(`pbj-${KEY}-settings`)) {
    if (!wrap) return;
    const box = wrap.querySelector('#pbj_pn_group_box');
    const listEl = wrap.querySelector('#pbj_pn_group_list');
    if (!box || !listEl) return;

    const groupMode = isGroupChat();
    box.hidden = !groupMode;
    lastGroupPanelSig = getGroupPanelSig();
    if (!groupMode) return;

    const members = getGroupMembers();
    listEl.replaceChildren();
    if (!members.length) {
        const empty = document.createElement('small');
        empty.className = 'pbj-desc';
        empty.textContent = 'No members in this group chat.';
        listEl.append(empty);
        return;
    }

    const groupId = getContext().groupId;
    for (const ch of members) {
        const eff = getEffectiveGroupSlot(ch, groupId);
        const data = eff.data;
        const row = document.createElement('div');
        row.className = 'pbj-pn-group-row';

        const pickGroupAvatar = () => {
            const curEff = getEffectiveGroupSlot(ch, groupId);
            openPicker(false, {
                ch,
                hasCustomAvatar: curEff.hasCustomAvatar,
                slotAvatarSrc: safeAvatarPath(curEff.slotAvatarPath) || defaultAvatarUrl(ch),
                onPick: (avatarVal) => {
                    patchGroupAlterEntry(ch.avatar, { avatar: avatarVal === undefined ? null : avatarVal }, groupId);
                    renderGroupAltersPanel();
                    applyChatAvatars();
                },
            });
        };

        const img = document.createElement('img');
        img.className = 'pbj-pn-group-avatar';
        img.alt = ch.name;
        img.title = 'Click to change group avatar';
        img.loading = 'lazy';
        img.src = safeAvatarPath(eff.avatarPath) || defaultAvatarUrl(ch);
        img.addEventListener('click', pickGroupAvatar);

        const name = document.createElement('span');
        name.className = 'pbj-pn-group-name';
        name.textContent = ch.name;
        name.title = ch.name;

        let midEl;
        if (data && data.slots.length > 1) {
            const sel = document.createElement('select');
            sel.className = 'text_pole pbj-pn-group-select';

            const cardActiveName = slotLabelOf(data, eff.cardActive);
            const followOpt = document.createElement('option');
            followOpt.value = '';
            followOpt.textContent = `Follow card (${cardActiveName})`;
            sel.append(followOpt);

            data.slots.forEach((_, i) => {
                const opt = document.createElement('option');
                opt.value = String(i);
                opt.textContent = slotLabelOf(data, i);
                sel.append(opt);
            });

            sel.value = eff.isSlotOverride ? String(eff.index) : '';
            sel.addEventListener('change', () => {
                const raw = sel.value;
                const nextIdx = raw === '' ? null : Number(raw);
                patchGroupAlterEntry(ch.avatar, { slot: Number.isInteger(nextIdx) ? nextIdx : null }, groupId);
                renderGroupAltersPanel();
                applyChatAvatars();
            });
            midEl = sel;
        } else {
            const status = document.createElement('span');
            status.className = 'pbj-pn-group-status';
            if (eff.hasCustomText && eff.hasCustomAvatar) status.textContent = 'Custom desc & avatar';
            else if (eff.hasCustomText) status.textContent = 'Custom description';
            else if (eff.hasCustomAvatar) status.textContent = 'Custom avatar';
            else status.textContent = 'Follow card (Original)';
            midEl = status;
        }

        const btns = document.createElement('span');
        btns.className = 'pbj-head-btns';

        const avBtn = document.createElement('button');
        avBtn.type = 'button';
        avBtn.className = 'pbj-reset pbj-edit-btn' + (eff.hasCustomAvatar ? ' pbj-active' : '');
        avBtn.title = 'Change group avatar';
        avBtn.setAttribute('aria-label', 'Change group avatar');
        avBtn.innerHTML = '<i class="fa-solid fa-image"></i>';
        avBtn.addEventListener('click', pickGroupAvatar);

        const descBtn = document.createElement('button');
        descBtn.type = 'button';
        descBtn.className = 'pbj-reset pbj-edit-btn' + (eff.hasCustomText ? ' pbj-active' : '');
        descBtn.title = 'Edit group description';
        descBtn.setAttribute('aria-label', 'Edit group description');
        descBtn.innerHTML = '<i class="fa-solid fa-pen"></i>';
        descBtn.addEventListener('click', () => openGroupDescEditor(ch, groupId));

        btns.append(avBtn, descBtn);
        row.append(img, name, midEl, btns);
        listEl.append(row);
    }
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
              <b>Peanut :: Alter Descriptions</b>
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

export function init() {
    if (initialized) return;
    initialized = true;
    const s = getSettings();

    // Butter 등 다른 모듈과 연동할 브릿지 등록
    registerPeanutBridge({
        getAlterAvatarPath: (m, ch) => {
            if (!isEnabled() || !ch) return null;
            if (isGroupChat()) {
                if (getSettings().avatarMode === 'new') {
                    return toZoomSafePath(m.extra?.alter_avatar);
                }
                const eff = getEffectiveGroupSlot(ch);
                return toZoomSafePath(eff?.avatarPath);
            }
            if (!state || stateKey !== ch.avatar) return null;
            return getSettings().avatarMode === 'new'
                ? toZoomSafePath(m.extra?.alter_avatar)
                : toZoomSafePath(state.slots[state.active]?.avatar?.path);
        },
        isHiResEnabled: () => isEnabled() && Boolean(getSettings().hiResAvatar),
        isStateStale: (avatar) => isEnabled() && !isGroupChat() && stateKey !== avatar,
        getSubfoldersAndSlots: (ch = null) => {
            const src = (ch && (!state || stateKey !== ch.avatar)) ? readCharAlterData(ch) : state;
            return {
                subfolders: Array.isArray(src?.subfolders) ? src.subfolders : [],
                slotNames: (src?.slots || []).map(sl => (sl.name || '').trim()).filter(Boolean),
            };
        },
        addSubfolder: (saveKey) => {
            if (!isEnabled() || !state || !saveKey) return;
            state.subfolders = Array.isArray(state.subfolders) ? state.subfolders : [];
            if (!state.subfolders.includes(saveKey)) {
                state.subfolders.push(saveKey);
                persist();
            }
        },
    });

    // 그룹챗 생성 직전: 그룹별 Alter Description 임시 적용 (1:1 캐릭터 카드는 수정하지 않음)
    registerInterceptor(() => {
        applyGroupDescOverrides();
    });

    const ctx = getContext();
    const { eventSource, event_types } = ctx;

    mountSettingsPanel();
    if (isEnabled()) {
        ensureMoreOption();
        setHiRes(s.hiResAvatar);
        applyAvatars();
        syncPersonaIfNeeded();
    }

    // 디스크립션 직접 편집 → 현재 활성 슬롯에 반영
    // 그룹챗에서 1:1 카드와 다른 Alter 슬롯을 편집 중일 때는 ST 기본 저장이 1:1 원본 description 을 덮어쓰지 않도록 차단
    document.addEventListener('input', (e) => {
        if (!isEnabled() || syncing || !state) return;
        const t = e.target;
        if (!t || t.id !== 'description_textarea') return;
        if (isGroupChat() && getActiveTabIndex() !== state.active) {
            e.stopPropagation();
        }
        const key = stateKey;
        clearTimeout(typeTimer);
        typeTimer = setTimeout(() => {
            if (!isEnabled() || key !== stateKey || editedChar()?.ch.avatar !== key || !state) return;
            syncText();
            const ch = editedChar()?.ch;
            const hasExistingMeta = Boolean(ch?.data?.extensions?.[CARD_EXT_KEY]);
            const hasAlterData = state.slots.length > 1 || Boolean(state.slots[0]?.avatar) || (Array.isArray(state.subfolders) && state.subfolders.length > 0);
            if (!hasExistingMeta && !hasAlterData) return;
            persist();
        }, TYPE_DEBOUNCE_MS);
    }, true);

    // 그룹챗에서 멤버 카드 열기/닫기 클릭 시 즉시 Alter 탭 바 동기화
    $(document).on('click', '#rm_group_members .group_member, #rm_button_back', () => {
        if (!isEnabled() || !isGroupChat()) return;
        setTimeout(() => {
            if (!isEnabled()) return;
            ensureMoreOption();
            if (syncStateIfNeeded()) applyAvatars({ includeCardList: false });
        }, 100);
    });

    // 페르소나 디스크립션 직접 편집 → 현재 활성 페르소나 슬롯에 반영
    $(document).on('input', '#persona_description', () => {
        if (!isEnabled() || pSyncing || !pState) return;
        const key = pKey;
        clearTimeout(pTypeTimer);
        pTypeTimer = setTimeout(() => {
            if (!isEnabled() || key !== pKey || !pState) return;
            syncPersonaText();
            persistPersona();
        }, TYPE_DEBOUNCE_MS);
    });

    // 페르소나 선택 클릭 시 즉시 동기화
    $(document).on('click', '#user_avatar_block .avatar_container', () => {
        if (!isEnabled()) return;
        setTimeout(() => { if (isEnabled()) syncPersonaIfNeeded(); }, 50);
    });

    // 페이지 이탈 전 대기 중인 저장을 즉시 전송
    window.addEventListener('pagehide', () => { flushPendingPersists(); });

    // 카드 내보내기(Export): 항상 Original 디스크립션으로 내보내고 설정에 따라 Alter 메타데이터 처리 후 복원
    document.addEventListener('click', async (e) => {
        if (!isEnabled()) return;
        const btn = e.target instanceof Element ? e.target.closest('.export_format') : null;
        if (!btn) return;
        const format = btn.getAttribute('data-format');
        const c = editedChar();
        if (!format || !c || !state) return;

        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();

        if ($('#export_format_popup').is(':visible')) {
            $('#export_button').trigger('click');
        }
        if (exporting) return;
        exporting = true;

        syncText();
        const exportKey = c.ch.avatar;
        const exportSnap = JSON.parse(JSON.stringify(state));
        const backupJson = JSON.stringify(exportSnap);
        const origText = exportSnap.slots[0]?.text ?? '';
        const includeAlters = getSettings().exportAlters;
        const extValue = includeAlters
            ? JSON.stringify({ ...exportSnap, active: 0 })
            : UNSET_SENTINEL;

        let overwroteDisk = false;
        try {
            await flushPendingPersists(exportKey);
            if (!saveExportBackup(exportKey, backupJson)) {
                throw new Error('Could not save local backup before export (localStorage unavailable or full). Export aborted to protect your Alter Descriptions.');
            }

            const prepRes = await fetch('/api/characters/merge-attributes', {
                method: 'POST',
                headers: getContext().getRequestHeaders(),
                body: JSON.stringify({
                    avatar: exportKey,
                    description: origText,
                    data: { description: origText, extensions: { [CARD_EXT_KEY]: extValue } },
                }),
            });
            if (!prepRes.ok) throw new Error(`Export preparation failed (HTTP ${prepRes.status})`);
            overwroteDisk = true;

            const response = await fetch('/api/characters/export', {
                method: 'POST',
                headers: getContext().getRequestHeaders(),
                body: JSON.stringify({ format, avatar_url: exportKey }),
            });
            if (!response.ok) throw new Error(`Export request failed (HTTP ${response.status})`);

            const filename = exportKey.replace(/\.png$/i, `.${format}`);
            const blob = await response.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.setAttribute('download', filename);
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (err) {
            console.error('[PB&J Peanut] export failed', err);
            toastr?.error?.(`카드 내보내기에 실패했습니다: ${escapeHtml(err?.message || '알 수 없는 오류')}`);
        } finally {
            if (overwroteDisk) {
                let restored = await persistSnapshot(exportKey, exportSnap, true);
                for (const delay of [500, 1500]) {
                    if (restored) break;
                    await new Promise(r => setTimeout(r, delay));
                    restored = await persistSnapshot(exportKey, exportSnap, true);
                }
                if (restored) {
                    clearExportBackup(exportKey);
                } else {
                    toastr?.error?.('내보내기 후 Alter 복구 저장에 실패했습니다. 새로고침하면 백업에서 자동 복원됩니다.');
                }
            } else {
                clearExportBackup(exportKey);
            }
            exporting = false;
        }
    }, true);

    // More... 드롭다운에서 Alter 프사 설정
    document.addEventListener('change', (e) => {
        if (!isEnabled()) return;
        const sel = e.target;
        if (!sel || sel.id !== 'char-management-dropdown') return;
        const opt = sel.selectedOptions?.[0];
        if (opt && opt.id === 'alterdesc_set_avatar') {
            e.stopPropagation();
            e.stopImmediatePropagation();
            sel.selectedIndex = 0;
            openPicker();
        }
    }, true);

    // 캐릭터 변경 감지 / UI 유지 (백업 폴링)
    setInterval(() => {
        if (!isEnabled() || document.hidden) return;
        mountSettingsPanel();
        ensureMoreOption();
        syncPersonaIfNeeded();
        if (getGroupPanelSig() !== lastGroupPanelSig) {
            renderGroupAltersPanel();
        }
        if (syncStateIfNeeded()) {
            applyAvatars();
        } else if (stateKey && document.getElementById('description_textarea') && !document.getElementById('alterdesc_row')) {
            render();
            applyAvatars();
        }
    }, 2000);

    // 생성 종료 / 중단 시 그룹 Alter Description 메모리 오버라이드 원복
    for (const name of ['GENERATION_ENDED', 'GENERATION_STOPPED']) {
        if (event_types?.[name]) {
            eventSource.on(event_types[name], () => {
                restoreGroupDescOverrides();
            });
        }
    }

    // 새 AI 메시지 수신 시 '변경 시점부터 적용' 스탬프 기록
    if (event_types?.MESSAGE_RECEIVED) {
        eventSource.on(event_types.MESSAGE_RECEIVED, (id) => {
            if (!isEnabled()) return;
            syncStateIfNeeded();
            stampMessage(id, true);
        });
    }

    if (event_types?.CHAT_CHANGED) {
        let chatChangeTimer = null;
        eventSource.on(event_types.CHAT_CHANGED, () => {
            restoreGroupDescOverrides();
            if (!isEnabled()) return;
            syncStateIfNeeded();
            renderGroupAltersPanel();
            applyPreviewAvatar();
            clearTimeout(chatChangeTimer);
            chatChangeTimer = setTimeout(() => {
                if (!isEnabled()) return;
                syncStateIfNeeded();
                renderGroupAltersPanel();
                const chat = getContext().chat;
                if (chat?.length === 1) stampMessage(0, false);
                applyAvatars({ includeCardList: false });
            }, 50);
        });
    }

    for (const name of ['APP_READY', 'CHARACTER_EDITED', 'GROUP_UPDATED']) {
        if (event_types?.[name]) {
            eventSource.on(event_types[name], () => {
                if (!isEnabled()) return;
                renderGroupAltersPanel();
                applyAvatars();
            });
        }
    }

    for (const name of ['CHARACTER_MESSAGE_RENDERED', 'MESSAGE_SWIPED', 'MESSAGE_UPDATED', 'MESSAGE_EDITED']) {
        if (event_types?.[name]) {
            eventSource.on(event_types[name], (id) => {
                if (!isEnabled()) return;
                if (typeof id === 'number') {
                    if (isButterHolding(id)) return;
                    applyMessageAvatarById(id);
                } else {
                    applyAvatars({ includeCardList: false });
                }
            });
        }
    }

    // #chat: 직계 자식(.mes) 추가 시 추가된 메시지만 즉시 교체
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
            const toApply = [];
            for (const el of addedMes) {
                const mesIdAttr = el.getAttribute('mesid');
                const mesId = mesIdAttr !== null ? Number(mesIdAttr) : NaN;
                if ((Number.isFinite(mesId) && isButterHolding(mesId)) || el.classList.contains('ad-holding')) {
                    continue;
                }
                toApply.push(el);
            }
            if (toApply.length) applyChatAvatars(toApply);
        }).observe(chatEl, { childList: true });
    }

    // 카드 목록 / 핫스왑: 한 프레임 내 여러 DOM 변경을 rAF로 1회 합치기
    let cardListRaf = 0;
    let cardFull = false;
    const cardRoots = new Set();
    const scheduleCardListAvatars = (muts) => {
        if (!isEnabled()) return;
        if (muts) {
            for (const mu of muts) {
                for (const n of mu.addedNodes) if (n.nodeType === 1) cardRoots.add(n);
            }
            if (!cardRoots.size && !cardFull) return;
            if (cardRoots.size > 200) { cardFull = true; cardRoots.clear(); }
        } else {
            cardFull = true;
        }
        if (cardListRaf) return;
        cardListRaf = requestAnimationFrame(() => {
            cardListRaf = 0;
            if (!isEnabled()) { cardFull = false; cardRoots.clear(); return; }
            const roots = cardFull ? null : [...cardRoots];
            cardFull = false;
            cardRoots.clear();
            applyCardListAvatars(roots);
        });
    };
    for (const id of ['rm_print_characters_block', 'HotSwapWrapper']) {
        const el = document.getElementById(id);
        if (el) new MutationObserver((muts) => scheduleCardListAvatars(muts)).observe(el, { childList: true, subtree: true });
    }

    // 대표 카드 미리보기: 단일 요소만 갱신 + circuit breaker
    const previewEl = document.getElementById('avatar_load_preview');
    if (previewEl) {
        const PREVIEW_MAX_RETRY = 3;
        const PREVIEW_RETRY_RESET_MS = 10000;
        let previewTrailingTimer = null;
        let previewRetries = 0;
        let previewLastRetryTs = 0;
        previewObs = new MutationObserver(() => {
            if (!isEnabled()) return;
            const now = performance.now();
            if (now - previewLoopGuard.ts < 1000) {
                if (previewLoopGuard.count >= 5) {
                    if (now - previewLastRetryTs > PREVIEW_RETRY_RESET_MS) previewRetries = 0;
                    if (!previewTrailingTimer && previewRetries < PREVIEW_MAX_RETRY) {
                        previewRetries++;
                        previewLastRetryTs = now;
                        previewTrailingTimer = setTimeout(() => {
                            previewTrailingTimer = null;
                            previewLoopGuard.count = 0;
                            if (isEnabled()) applyPreviewAvatar();
                        }, 300);
                    }
                    return;
                }
                previewLoopGuard.count++;
            } else {
                previewLoopGuard.count = 1;
                previewLoopGuard.ts = now;
            }
            applyPreviewAvatar();
        });
        previewObs.observe(previewEl, { attributes: true, attributeFilter: ['src'] });
    }

    // 모듈 on/off 스위치 즉시 반영
    document.addEventListener('pbj:toggle', (e) => {
        if (e.detail?.key !== KEY) return;
        if (e.detail.enabled) {
            ensureMoreOption();
            setHiRes(getSettings().hiResAvatar);
            renderGroupAltersPanel();
            applyAvatars();
            syncPersonaIfNeeded();
        } else {
            restoreGroupDescOverrides();
            clearTimeout(typeTimer);
            clearTimeout(pTypeTimer);
            flushPendingPersists();
            closePicker();
            $('#alterdesc_wrap, #alterdesc_row, #alterdesc_persona_row, #alterdesc_set_avatar, .alterdesc-picker-overlay').remove();
            setHiRes(false);
            applyCardListAvatars();
            applyPreviewAvatar();
            applyChatAvatars();
            state = null;
            stateKey = null;
            pState = null;
            pKey = null;
        }
    });
}
