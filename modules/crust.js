// crust.js - Crust (Misc Tools: Variables & Injections 관리)
// 하는 일:
//   1) Chat Variables (chat_metadata.variables) 조회 · 추가 · 수정 · 삭제
//   2) Global Variables (extension_settings.variables.global) 조회 · 추가 · 수정 · 삭제
//   3) Chat Prompt Injections (chat_metadata.script_injects + setExtensionPrompt) 조회 · 추가 · 수정 · 삭제
// 설정 키: getAllSettings().crust
// 의존: settings.js

import { extension_settings, saveMetadataDebounced } from '../../../../extensions.js';
import {
    chat_metadata,
    eventSource,
    event_types,
    getCurrentChatId,
    saveSettingsDebounced,
} from '../../../../../script.js';
import { Popup, POPUP_TYPE, POPUP_RESULT } from '../../../../popup.js';
import { getAllSettings } from './settings.js';

const KEY = 'crust';
const INJECT_PREFIX = 'script_inject_';

function getSettings() {
    const pantry = getAllSettings();
    if (!pantry[KEY]) pantry[KEY] = {};
    return pantry[KEY];
}

const isEnabled = () => !!getSettings().enabled;

const POS_LABELS = {
    2: 'Before',
    0: 'After',
    1: 'Depth',
    '-1': 'None',
};

const ROLE_LABELS = {
    0: 'System',
    1: 'User',
    2: 'Assistant',
};

const ctx = () => SillyTavern.getContext();

function formatVal(v) {
    if (v === undefined || v === null) return '';
    return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
}

function previewText(v, max = 90) {
    let s = formatVal(v);
    if (s.length > max * 4) s = s.slice(0, max * 4); // 공백 정규화 전에 먼저 자름 (큰 값 O(len) 방지)
    const flat = s.replace(/\s+/g, ' ').trim();
    if (!flat) return '(empty)';
    return flat.length > max ? flat.slice(0, max) + '…' : flat;
}

// 원래 값이 숫자/객체였으면 편집 후에도 타입을 유지 (JSON 파싱 실패 시 문자열 그대로)
function coerceValue(original, text) {
    if (original === undefined || typeof original === 'string') return text;
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

function activateOnKey(e, fn) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    fn();
}

/* ---------- 1. 데이터 접근 (Chat Vars / Global Vars / Chat Injections) ---------- */

function hasChat() {
    return !!getCurrentChatId();
}

function getChatVars(create = false) {
    if (!hasChat()) return null;
    if (create && (!chat_metadata.variables || typeof chat_metadata.variables !== 'object')) {
        chat_metadata.variables = {};
    }
    return chat_metadata.variables && typeof chat_metadata.variables === 'object' ? chat_metadata.variables : {};
}

function getGlobalVars(create = false) {
    if (create) {
        if (!extension_settings.variables || typeof extension_settings.variables !== 'object') {
            extension_settings.variables = {};
        }
        if (!extension_settings.variables.global || typeof extension_settings.variables.global !== 'object') {
            extension_settings.variables.global = {};
        }
    }
    const g = extension_settings.variables?.global;
    return g && typeof g === 'object' ? g : {};
}

function getChatInjects(create = false) {
    if (!hasChat()) return null;
    if (create && (!chat_metadata.script_injects || typeof chat_metadata.script_injects !== 'object')) {
        chat_metadata.script_injects = {};
    }
    return chat_metadata.script_injects && typeof chat_metadata.script_injects === 'object'
        ? chat_metadata.script_injects
        : {};
}

function syncInjectPrompt(id, entry) {
    const setPrompt = ctx().setExtensionPrompt;
    if (typeof setPrompt !== 'function') return;
    const slot = `${INJECT_PREFIX}${id}`;
    if (!entry || !entry.value) {
        setPrompt(slot, '', 1, 0, false, 0);
        return;
    }
    const pos = Number(entry.position ?? 1);
    const depth = Math.max(0, Number(entry.depth ?? 4) || 0);
    const scan = !!entry.scan;
    const role = Number(entry.role ?? 0) || 0;
    setPrompt(slot, String(entry.value), pos, depth, scan, role);
}

/* ---------- 2. 편집 / 확인 팝업 ---------- */

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

async function confirmAction(title, message, okLabel = 'Delete') {
    const wrap = document.createElement('div');
    wrap.className = 'pbj-cr-popup';
    const h = document.createElement('h3');
    h.textContent = title;
    const p = document.createElement('p');
    p.textContent = message;
    wrap.append(h, p);
    const res = await new Popup(wrap, POPUP_TYPE.CONFIRM, '', {
        okButton: okLabel,
        cancelButton: 'Cancel',
    }).show();
    return res === POPUP_RESULT.AFFIRMATIVE;
}

async function openVarModal({ title, initialKey = '', initialVal = '' }) {
    const wrap = document.createElement('div');
    wrap.className = 'pbj-cr-popup';
    wrap.innerHTML = `
        <h3></h3>
        <div class="pbj-cr-form">
            <label class="pbj-cr-label">
                <span>Variable name</span>
                <input type="text" class="text_pole pbj-cr-in-key" autocomplete="off" placeholder="e.g. mood, score" />
            </label>
            <label class="pbj-cr-label">
                <span>Value</span>
                <textarea class="text_pole pbj-cr-in-val" rows="6" placeholder="Value (string or JSON)"></textarea>
            </label>
        </div>`;
    wrap.querySelector('h3').textContent = title;
    const keyInput = wrap.querySelector('.pbj-cr-in-key');
    const valInput = wrap.querySelector('.pbj-cr-in-val');
    keyInput.value = initialKey;
    valInput.value = formatVal(initialVal);

    const res = await new Popup(wrap, POPUP_TYPE.CONFIRM, '', {
        okButton: 'Save',
        cancelButton: 'Cancel',
        allowVerticalScrolling: true,
    }).show();
    if (res !== POPUP_RESULT.AFFIRMATIVE) return null;

    const name = keyInput.value.trim();
    if (!name) {
        window.toastr?.warning('Variable name cannot be empty.', 'Crust');
        return null;
    }
    if (FORBIDDEN_KEYS.has(name)) {
        window.toastr?.warning(`"${name}" cannot be used as a variable name.`, 'Crust');
        return null;
    }
    return { key: name, value: valInput.value };
}

async function openInjectModal({ title, initialId = '', initial = {} }) {
    const wrap = document.createElement('div');
    wrap.className = 'pbj-cr-popup';
    wrap.innerHTML = `
        <h3></h3>
        <div class="pbj-cr-form">
            <label class="pbj-cr-label">
                <span>Injection ID</span>
                <input type="text" class="text_pole pbj-cr-in-id" autocomplete="off" placeholder="e.g. my_note" />
            </label>
            <div class="pbj-cr-grid">
                <label class="pbj-cr-label">
                    <span>Position</span>
                    <select class="text_pole pbj-cr-in-pos">
                        <option value="1">In-chat @ Depth</option>
                        <option value="2">Before Main Prompt</option>
                        <option value="0">After Main Prompt</option>
                        <option value="-1">None</option>
                    </select>
                </label>
                <label class="pbj-cr-label">
                    <span>Depth</span>
                    <input type="number" class="text_pole pbj-cr-in-depth" min="0" />
                </label>
                <label class="pbj-cr-label">
                    <span>Role</span>
                    <select class="text_pole pbj-cr-in-role">
                        <option value="0">System</option>
                        <option value="1">User</option>
                        <option value="2">Assistant</option>
                    </select>
                </label>
            </div>
            <div class="pbj-cr-checks">
                <label><input type="checkbox" class="pbj-cr-in-scan" /><span>Scan (World Info)</span></label>
                <label><input type="checkbox" class="pbj-cr-in-eph" /><span>Ephemeral (one-shot)</span></label>
            </div>
            <label class="pbj-cr-label">
                <span>Prompt text</span>
                <textarea class="text_pole pbj-cr-in-val" rows="6" placeholder="Text to inject into the prompt"></textarea>
            </label>
        </div>`;

    wrap.querySelector('h3').textContent = title;
    const idIn = wrap.querySelector('.pbj-cr-in-id');
    const posIn = wrap.querySelector('.pbj-cr-in-pos');
    const depthIn = wrap.querySelector('.pbj-cr-in-depth');
    const roleIn = wrap.querySelector('.pbj-cr-in-role');
    const scanIn = wrap.querySelector('.pbj-cr-in-scan');
    const ephIn = wrap.querySelector('.pbj-cr-in-eph');
    const valIn = wrap.querySelector('.pbj-cr-in-val');

    idIn.value = initialId;
    posIn.value = String(initial.position ?? 1);
    depthIn.value = String(initial.depth ?? 4);
    roleIn.value = String(initial.role ?? 0);
    scanIn.checked = !!initial.scan;
    ephIn.checked = !!initial.ephemeral;
    valIn.value = String(initial.value ?? '');

    const syncDepth = () => {
        const isDepth = Number(posIn.value) === 1;
        depthIn.disabled = !isDepth;
        roleIn.disabled = !isDepth;
    };
    posIn.addEventListener('change', syncDepth);
    syncDepth();

    const res = await new Popup(wrap, POPUP_TYPE.CONFIRM, '', {
        okButton: 'Save',
        cancelButton: 'Cancel',
        allowVerticalScrolling: true,
        wide: true,
    }).show();
    if (res !== POPUP_RESULT.AFFIRMATIVE) return null;

    const id = idIn.value.trim();
    if (!id) {
        window.toastr?.warning('Injection ID cannot be empty.', 'Crust');
        return null;
    }
    if (FORBIDDEN_KEYS.has(id)) {
        window.toastr?.warning(`"${id}" cannot be used as an injection ID.`, 'Crust');
        return null;
    }
    return {
        id,
        entry: {
            ...initial,
            value: valIn.value,
            position: Number(posIn.value),
            depth: Math.max(0, Math.floor(Number(depthIn.value)) || 0),
            role: Number(roleIn.value) || 0,
            scan: scanIn.checked,
            ephemeral: ephIn.checked,
        },
    };
}

/* ---------- 3. 설정 UI ---------- */

const BOXES_HTML = `
<fieldset class="pbj-box pbj-collapsible">
    <legend class="pbj-toggle" tabindex="0" role="button" aria-expanded="true">
        <i class="fa-solid fa-wrench"></i>Variables &amp; Injections<i class="fa-solid fa-chevron-right pbj-chevron"></i>
    </legend>
    <div class="pbj-item">
        <div class="pbj-cr-tabs" role="tablist">
            <button type="button" role="tab" class="pbj-cr-tab pbj-cr-tab-active" data-cr-tab="cv" aria-selected="true">
                <span class="pbj-cr-tab-top"><i class="fa-solid fa-comments"></i><span class="pbj-cr-count" id="pbj_cr_cv_count">0</span></span>
                <span class="pbj-cr-tab-label">Chat Variables</span>
            </button>
            <button type="button" role="tab" class="pbj-cr-tab" data-cr-tab="gv" aria-selected="false">
                <span class="pbj-cr-tab-top"><i class="fa-solid fa-globe"></i><span class="pbj-cr-count" id="pbj_cr_gv_count">0</span></span>
                <span class="pbj-cr-tab-label">Global Variables</span>
            </button>
            <button type="button" role="tab" class="pbj-cr-tab" data-cr-tab="inj" aria-selected="false">
                <span class="pbj-cr-tab-top"><i class="fa-solid fa-syringe"></i><span class="pbj-cr-count" id="pbj_cr_inj_count">0</span></span>
                <span class="pbj-cr-tab-label">Chat Injections</span>
            </button>
        </div>
    </div>
    <div class="pbj-item">
        <div class="pbj-cr-pane" data-cr-pane="cv" role="tabpanel">
            <div class="pbj-cr-bar">
                <input type="text" id="pbj_cr_cv_search" class="text_pole pbj-cr-search" placeholder="Filter chat variables..." />
                <button type="button" class="pbj-cr-btn" id="pbj_cr_cv_add" title="Add chat variable" aria-label="Add chat variable"><i class="fa-solid fa-plus"></i></button>
                <button type="button" class="pbj-cr-btn" id="pbj_cr_cv_refresh" title="Refresh" aria-label="Refresh"><i class="fa-solid fa-rotate"></i></button>
                <button type="button" class="pbj-cr-btn pbj-cr-danger" id="pbj_cr_cv_clear" title="Clear all chat variables" aria-label="Clear all chat variables"><i class="fa-solid fa-trash-can"></i></button>
            </div>
            <div class="pbj-cr-list" id="pbj_cr_cv_list"></div>
            <small class="pbj-desc pbj-cr-desc">Inspect &amp; edit local chat variables (/setvar).</small>
        </div>

        <div class="pbj-cr-pane" data-cr-pane="gv" role="tabpanel" hidden>
            <div class="pbj-cr-bar">
                <input type="text" id="pbj_cr_gv_search" class="text_pole pbj-cr-search" placeholder="Filter global variables..." />
                <button type="button" class="pbj-cr-btn" id="pbj_cr_gv_add" title="Add global variable" aria-label="Add global variable"><i class="fa-solid fa-plus"></i></button>
                <button type="button" class="pbj-cr-btn" id="pbj_cr_gv_refresh" title="Refresh" aria-label="Refresh"><i class="fa-solid fa-rotate"></i></button>
                <button type="button" class="pbj-cr-btn pbj-cr-danger" id="pbj_cr_gv_clear" title="Clear all global variables" aria-label="Clear all global variables"><i class="fa-solid fa-trash-can"></i></button>
            </div>
            <div class="pbj-cr-list" id="pbj_cr_gv_list"></div>
            <small class="pbj-desc pbj-cr-desc">Inspect &amp; edit global variables (/setglobalvar).</small>
        </div>

        <div class="pbj-cr-pane" data-cr-pane="inj" role="tabpanel" hidden>
            <div class="pbj-cr-bar">
                <input type="text" id="pbj_cr_inj_search" class="text_pole pbj-cr-search" placeholder="Filter prompt injections..." />
                <button type="button" class="pbj-cr-btn" id="pbj_cr_inj_add" title="Add prompt injection" aria-label="Add prompt injection"><i class="fa-solid fa-plus"></i></button>
                <button type="button" class="pbj-cr-btn" id="pbj_cr_inj_refresh" title="Refresh" aria-label="Refresh"><i class="fa-solid fa-rotate"></i></button>
                <button type="button" class="pbj-cr-btn pbj-cr-danger" id="pbj_cr_inj_clear" title="Clear all chat injections" aria-label="Clear all chat injections"><i class="fa-solid fa-trash-can"></i></button>
            </div>
            <div class="pbj-cr-list" id="pbj_cr_inj_list"></div>
            <small class="pbj-desc pbj-cr-desc">Inspect &amp; edit /inject prompt injections for this chat.</small>
        </div>
    </div>
    <small class="pbj-desc pbj-hint">Click to expand: inspect &amp; edit chat/global variables and prompt injections.</small>
</fieldset>`;

// 행 하나를 만든다. 클릭/키보드 처리는 bindList()가 목록 단위로 위임 처리한다 (행마다 리스너를 달지 않음)
function makeRow({ key, meta = '', value }) {
    const row = document.createElement('div');
    row.className = 'pbj-cr-row';
    row.dataset.key = key;

    const main = document.createElement('div');
    main.className = 'pbj-cr-main';
    main.tabIndex = 0;
    main.role = 'button';
    main.title = 'Click to edit';
    main.dataset.act = 'edit';

    const top = document.createElement('div');
    top.className = 'pbj-cr-top';
    const keyEl = document.createElement('span');
    keyEl.className = 'pbj-cr-key';
    keyEl.textContent = key;
    top.append(keyEl);

    if (meta) {
        const metaEl = document.createElement('span');
        metaEl.className = 'pbj-cr-meta';
        metaEl.textContent = meta;
        top.append(metaEl);
    }

    const valEl = document.createElement('div');
    valEl.className = 'pbj-cr-val';
    valEl.textContent = previewText(value, 240);

    main.append(top, valEl);

    const actions = document.createElement('div');
    actions.className = 'pbj-cr-actions';

    const mkIconBtn = (cls, title, icon, act) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = cls;
        b.title = title;
        b.dataset.act = act;
        b.setAttribute('aria-label', title);
        b.innerHTML = `<i class="fa-solid ${icon}"></i>`;
        return b;
    };

    actions.append(
        mkIconBtn('pbj-cr-icon-btn', 'Edit', 'fa-pencil', 'edit'),
        mkIconBtn('pbj-cr-icon-btn pbj-cr-danger', 'Delete', 'fa-trash-can', 'delete'),
    );
    row.append(main, actions);
    return row;
}

// 목록 컨테이너 하나에 리스너 2개만 달아 모든 행의 편집/삭제를 처리 (렌더마다 리스너 재생성 없음)
function bindList(list, { onEdit, onDelete }) {
    const dispatch = (target) => {
        const actEl = target.closest?.('[data-act]');
        const row = target.closest?.('.pbj-cr-row');
        if (!actEl || !row || !list.contains(row)) return;
        (actEl.dataset.act === 'delete' ? onDelete : onEdit)(row.dataset.key);
    };
    list.addEventListener('click', (e) => dispatch(e.target));
    list.addEventListener('keydown', (e) => {
        if (!e.target.classList?.contains('pbj-cr-main')) return;
        activateOnKey(e, () => dispatch(e.target));
    });
}

function debounce(fn, ms = 120) {
    let t = null;
    return () => {
        clearTimeout(t);
        t = setTimeout(fn, ms);
    };
}

function makeEmpty(text) {
    const el = document.createElement('div');
    el.className = 'pbj-cr-empty';
    el.textContent = text;
    return el;
}

function injectMetaLabel(entry) {
    const pos = Number(entry?.position ?? 1);
    const posText = pos === 1
        ? `Depth ${entry?.depth ?? 4} · ${ROLE_LABELS[entry?.role ?? 0] ?? 'System'}`
        : (POS_LABELS[pos] ?? `Pos ${pos}`);
    return entry?.ephemeral ? `${posText} · 1x` : posText;
}

async function confirmOverwrite(name) {
    return confirmAction('Overwrite?', `"${name}" already exists. Overwrite it?`, 'Overwrite');
}

let refreshAllFn = null;
let syncPollFn = null;

function bindPanel(wrap) {
    const byId = (id) => wrap.querySelector(`#${id}`);
    const setText = (el, text) => {
        if (el.textContent !== text) el.textContent = text;
    };
    // 목록 교체 시 스크롤 위치 유지
    const setList = (list, node) => {
        const top = list.scrollTop;
        list.replaceChildren(node);
        if (top) list.scrollTop = top;
    };

    // --- 1. Chat Variables ---
    const renderChatVars = () => {
        const list = byId('pbj_cr_cv_list');
        const countEl = byId('pbj_cr_cv_count');
        const addBtn = byId('pbj_cr_cv_add');
        const clearBtn = byId('pbj_cr_cv_clear');
        const vars = getChatVars();

        if (!vars) {
            setText(countEl, '0');
            addBtn.disabled = true;
            clearBtn.disabled = true;
            setList(list, makeEmpty('Open a chat to manage chat variables.'));
            return;
        }

        const keys = Object.keys(vars);
        setText(countEl, String(keys.length));
        addBtn.disabled = false;
        clearBtn.disabled = keys.length === 0;

        const q = byId('pbj_cr_cv_search').value.trim().toLowerCase();
        const filtered = q
            ? keys.filter((k) => k.toLowerCase().includes(q) || formatVal(vars[k]).toLowerCase().includes(q))
            : keys;

        if (!filtered.length) {
            setList(list, makeEmpty(keys.length ? 'No matching variables.' : 'No chat variables in this chat.'));
            return;
        }

        const frag = document.createDocumentFragment();
        for (const k of filtered) frag.append(makeRow({ key: k, value: vars[k] }));
        setList(list, frag);
    };

    const editChatVar = async (k) => {
        const orig = getChatVars()?.[k];
        const out = await openVarModal({ title: 'Edit Chat Variable', initialKey: k, initialVal: orig });
        if (!out) return;
        const cur = getChatVars(true);
        if (!cur) return;
        if (out.key !== k) {
            if (Object.hasOwn(cur, out.key) && !(await confirmOverwrite(out.key))) return;
            delete cur[k];
        }
        cur[out.key] = coerceValue(orig, out.value);
        saveMetadataDebounced();
        renderNow('cv');
    };

    const deleteChatVar = async (k) => {
        if (!(await confirmAction('Delete Chat Variable', `Delete "${k}" from this chat?`))) return;
        const cur = getChatVars();
        if (!cur) return;
        delete cur[k];
        saveMetadataDebounced();
        renderNow('cv');
    };

    // --- 2. Global Variables ---
    const renderGlobalVars = () => {
        const list = byId('pbj_cr_gv_list');
        const countEl = byId('pbj_cr_gv_count');
        const clearBtn = byId('pbj_cr_gv_clear');
        const vars = getGlobalVars();
        const keys = Object.keys(vars);

        setText(countEl, String(keys.length));
        clearBtn.disabled = keys.length === 0;

        const q = byId('pbj_cr_gv_search').value.trim().toLowerCase();
        const filtered = q
            ? keys.filter((k) => k.toLowerCase().includes(q) || formatVal(vars[k]).toLowerCase().includes(q))
            : keys;

        if (!filtered.length) {
            setList(list, makeEmpty(keys.length ? 'No matching global variables.' : 'No global variables saved.'));
            return;
        }

        const frag = document.createDocumentFragment();
        for (const k of filtered) frag.append(makeRow({ key: k, value: vars[k] }));
        setList(list, frag);
    };

    const editGlobalVar = async (k) => {
        const orig = getGlobalVars()[k];
        const out = await openVarModal({ title: 'Edit Global Variable', initialKey: k, initialVal: orig });
        if (!out) return;
        const cur = getGlobalVars(true);
        if (out.key !== k) {
            if (Object.hasOwn(cur, out.key) && !(await confirmOverwrite(out.key))) return;
            delete cur[k];
        }
        cur[out.key] = coerceValue(orig, out.value);
        saveSettingsDebounced();
        renderNow('gv');
    };

    const deleteGlobalVar = async (k) => {
        if (!(await confirmAction('Delete Global Variable', `Delete global variable "${k}"?`))) return;
        const cur = getGlobalVars();
        delete cur[k];
        saveSettingsDebounced();
        renderNow('gv');
    };

    // --- 3. Chat Injections ---
    const renderInjects = () => {
        const list = byId('pbj_cr_inj_list');
        const countEl = byId('pbj_cr_inj_count');
        const addBtn = byId('pbj_cr_inj_add');
        const clearBtn = byId('pbj_cr_inj_clear');
        const injects = getChatInjects();

        if (!injects) {
            setText(countEl, '0');
            addBtn.disabled = true;
            clearBtn.disabled = true;
            setList(list, makeEmpty('Open a chat to manage prompt injections.'));
            return;
        }

        const ids = Object.keys(injects);
        setText(countEl, String(ids.length));
        addBtn.disabled = false;
        clearBtn.disabled = ids.length === 0;

        const q = byId('pbj_cr_inj_search').value.trim().toLowerCase();
        const filtered = q
            ? ids.filter((id) => id.toLowerCase().includes(q) || String(injects[id]?.value ?? '').toLowerCase().includes(q))
            : ids;

        if (!filtered.length) {
            setList(list, makeEmpty(ids.length ? 'No matching injections.' : 'No prompt injections in this chat.'));
            return;
        }

        const frag = document.createDocumentFragment();
        for (const id of filtered) {
            const entry = injects[id] ?? {};
            frag.append(makeRow({ key: id, meta: injectMetaLabel(entry), value: entry.value ?? '' }));
        }
        setList(list, frag);
    };

    const editInject = async (id) => {
        const fresh = getChatInjects()?.[id];
        if (!fresh) return;
        const out = await openInjectModal({ title: 'Edit Prompt Injection', initialId: id, initial: fresh });
        if (!out) return;
        const cur = getChatInjects(true);
        if (!cur) return;
        if (out.id !== id) {
            if (Object.hasOwn(cur, out.id) && !(await confirmOverwrite(out.id))) return;
            delete cur[id];
            syncInjectPrompt(id, null);
        }
        cur[out.id] = out.entry;
        syncInjectPrompt(out.id, out.entry);
        saveMetadataDebounced();
        renderNow('inj');
    };

    const deleteInject = async (id) => {
        if (!(await confirmAction('Delete Prompt Injection', `Delete injection "${id}" from this chat?`))) return;
        const cur = getChatInjects();
        if (!cur) return;
        delete cur[id];
        syncInjectPrompt(id, null);
        saveMetadataDebounced();
        renderNow('inj');
    };

    // --- 갱신 제어: 활성 탭만, 데이터가 바뀌었을 때만, 패널이 실제로 보일 때만 ---
    const renderers = { cv: renderChatVars, gv: renderGlobalVars, inj: renderInjects };
    const safeSig = (v) => {
        try {
            return JSON.stringify(v);
        } catch {
            return Symbol(); // 직렬화 불가 값이 다음 비교에서 고정 일치하지 않도록 매번 새 값 반환
        }
    };
    const sigOf = {
        cv: () => safeSig([getCurrentChatId(), getChatVars()]),
        gv: () => safeSig(getGlobalVars()),
        inj: () => safeSig([getCurrentChatId(), getChatInjects()]),
    };
    const renderedSig = { cv: null, gv: null, inj: null };
    let activeTab = 'cv';

    // 직접 렌더(편집/삭제/새로고침 직후): 시그니처도 같이 갱신해 다음 폴링에서 중복 렌더 방지
    const renderNow = (key) => {
        renderedSig[key] = sigOf[key]();
        renderers[key]();
    };

    const varBox = wrap.querySelector('.pbj-collapsible');
    let panelVisible = typeof IntersectionObserver !== 'function'; // 미지원 환경은 항상 보이는 것으로 간주
    const isActive = () =>
        isEnabled() && panelVisible && !document.hidden && !varBox.classList.contains('pbj-collapsed');

    // 탭 카운트는 가볍게 항상 갱신 (키 개수만 센다)
    const updateCounts = () => {
        setText(byId('pbj_cr_cv_count'), String(Object.keys(getChatVars() ?? {}).length));
        setText(byId('pbj_cr_gv_count'), String(Object.keys(getGlobalVars()).length));
        setText(byId('pbj_cr_inj_count'), String(Object.keys(getChatInjects() ?? {}).length));
    };

    const refreshAll = (force = false) => {
        if (!force && !isActive()) return;
        updateCounts();
        const sig = sigOf[activeTab]();
        if (!force && sig === renderedSig[activeTab]) return;
        renderedSig[activeTab] = sig;
        renderers[activeTab]();
    };
    refreshAllFn = refreshAll;

    // 검색 (debounce) / 목록 이벤트 위임 / 버튼 바인딩
    byId('pbj_cr_cv_search').addEventListener('input', debounce(renderChatVars));
    byId('pbj_cr_gv_search').addEventListener('input', debounce(renderGlobalVars));
    byId('pbj_cr_inj_search').addEventListener('input', debounce(renderInjects));

    bindList(byId('pbj_cr_cv_list'), { onEdit: editChatVar, onDelete: deleteChatVar });
    bindList(byId('pbj_cr_gv_list'), { onEdit: editGlobalVar, onDelete: deleteGlobalVar });
    bindList(byId('pbj_cr_inj_list'), { onEdit: editInject, onDelete: deleteInject });

    byId('pbj_cr_cv_refresh').addEventListener('click', () => renderNow('cv'));
    byId('pbj_cr_gv_refresh').addEventListener('click', () => renderNow('gv'));
    byId('pbj_cr_inj_refresh').addEventListener('click', () => renderNow('inj'));

    byId('pbj_cr_cv_add').addEventListener('click', async () => {
        if (!hasChat()) return;
        const out = await openVarModal({ title: 'Add Chat Variable' });
        if (!out) return;
        const cur = getChatVars(true);
        if (!cur) return;
        if (Object.hasOwn(cur, out.key) && !(await confirmOverwrite(out.key))) return;
        cur[out.key] = out.value;
        saveMetadataDebounced();
        renderNow('cv');
    });

    byId('pbj_cr_gv_add').addEventListener('click', async () => {
        const out = await openVarModal({ title: 'Add Global Variable' });
        if (!out) return;
        const cur = getGlobalVars(true);
        if (Object.hasOwn(cur, out.key) && !(await confirmOverwrite(out.key))) return;
        cur[out.key] = out.value;
        saveSettingsDebounced();
        renderNow('gv');
    });

    byId('pbj_cr_inj_add').addEventListener('click', async () => {
        if (!hasChat()) return;
        const out = await openInjectModal({ title: 'Add Prompt Injection' });
        if (!out) return;
        const cur = getChatInjects(true);
        if (!cur) return;
        if (Object.hasOwn(cur, out.id) && !(await confirmOverwrite(out.id))) return;
        cur[out.id] = out.entry;
        syncInjectPrompt(out.id, out.entry);
        saveMetadataDebounced();
        renderNow('inj');
    });

    byId('pbj_cr_cv_clear').addEventListener('click', async () => {
        const cur = getChatVars();
        const count = cur ? Object.keys(cur).length : 0;
        if (!count) return;
        if (!(await confirmAction('Clear All Chat Variables', `Delete all ${count} variable(s) in this chat?`, 'Clear all'))) return;
        chat_metadata.variables = {};
        saveMetadataDebounced();
        renderNow('cv');
    });

    byId('pbj_cr_gv_clear').addEventListener('click', async () => {
        const cur = getGlobalVars();
        const count = Object.keys(cur).length;
        if (!count) return;
        if (!(await confirmAction('Clear All Global Variables', `Delete all ${count} global variable(s)?\n\nWarning: Global variables are shared across all chats, Quick Replies, and other extensions. This cannot be undone.`, 'Clear all'))) return;
        if (extension_settings.variables) extension_settings.variables.global = {};
        saveSettingsDebounced();
        renderNow('gv');
    });

    byId('pbj_cr_inj_clear').addEventListener('click', async () => {
        const cur = getChatInjects();
        const ids = cur ? Object.keys(cur) : [];
        if (!ids.length) return;
        if (!(await confirmAction('Clear All Chat Injections', `Delete all ${ids.length} prompt injection(s) in this chat?`, 'Clear all'))) return;
        for (const id of ids) syncInjectPrompt(id, null);
        chat_metadata.script_injects = {};
        saveMetadataDebounced();
        renderNow('inj');
    });

    // 섹션 전환 버튼 (처음 보는 탭만 강제 렌더, 이후엔 시그니처 비교)
    const tabBtns = Array.from(wrap.querySelectorAll('.pbj-cr-tab[data-cr-tab]'));
    const panes = Array.from(wrap.querySelectorAll('.pbj-cr-pane[data-cr-pane]'));
    const selectTab = (key) => {
        activeTab = key;
        for (const btn of tabBtns) {
            const on = btn.dataset.crTab === key;
            btn.classList.toggle('pbj-cr-tab-active', on);
            btn.setAttribute('aria-selected', String(on));
        }
        for (const pane of panes) {
            pane.hidden = pane.dataset.crPane !== key;
        }
        refreshAll(renderedSig[key] === null);
    };
    for (const btn of tabBtns) {
        btn.addEventListener('click', () => selectTab(btn.dataset.crTab));
    }

    // 접이식 박스
    for (const box of wrap.querySelectorAll('.pbj-collapsible')) {
        const head = box.querySelector('.pbj-toggle');
        const toggle = () => {
            const collapsed = box.classList.toggle('pbj-collapsed');
            head.setAttribute('aria-expanded', String(!collapsed));
            syncPoll();
            if (!collapsed) refreshAll(true);
        };
        head.addEventListener('click', toggle);
        head.addEventListener('keydown', (e) => activateOnKey(e, toggle));
        box.querySelector('.pbj-hint')?.addEventListener('click', toggle);
    }

    // 패널이 실제로 보이는 동안에만(isActive) 폴링 타이머 가동 (접히거나 숨겨지면 즉시 해제)
    let pollTimer = null;
    const syncPoll = () => {
        if (isActive()) {
            if (pollTimer === null) pollTimer = setInterval(() => refreshAll(), 1500);
        } else if (pollTimer !== null) {
            clearInterval(pollTimer);
            pollTimer = null;
        }
    };
    syncPollFn = syncPoll;

    // 탭을 열 때 박스가 펼쳐져 있는 경우에만 최신 상태로 갱신
    const tab = document.querySelector(`.pbj-tab[data-pbj-tab="${KEY}"]`);
    tab?.addEventListener('click', () => {
        if (!isEnabled() || !tab.classList.contains('pbj-tab-active')) return;
        if (!varBox.classList.contains('pbj-collapsed')) refreshAll(true);
    });

    // 패널이 화면에 보이는지 추적 (checkVisibility()처럼 레이아웃을 강제하지 않음)
    if (typeof IntersectionObserver === 'function') {
        new IntersectionObserver((entries) => {
            panelVisible = entries[entries.length - 1].isIntersecting;
            syncPoll();
            if (isEnabled() && panelVisible) refreshAll();
        }).observe(wrap);
    }

    document.addEventListener('visibilitychange', () => {
        syncPoll();
        if (isActive()) refreshAll();
    });

    syncPoll();
    if (isEnabled()) updateCounts();
}

function buildPanel() {
    const wrap = document.createElement('div');
    wrap.id = `pbj-${KEY}-settings`;
    wrap.className = 'pbj-settings';

    const slot = document.getElementById(`pbj-panel-${KEY}`);
    if (slot) {
        wrap.innerHTML = BOXES_HTML;
        slot.replaceChildren(wrap);
    } else {
        const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!host || document.getElementById(wrap.id)) return;
        wrap.innerHTML = `
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>Crust :: Misc Tools</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">${BOXES_HTML}</div>
            </div>`;
        host.append(wrap);
    }

    bindPanel(wrap);
}

/* ---------- 시작 ---------- */

let initialized = false;

export function init() {
    if (initialized) return;
    initialized = true;

    getSettings();
    buildPanel();

    const onChange = () => {
        if (!isEnabled()) return;
        refreshAllFn?.();
    };
    const onChatChange = () => {
        if (!isEnabled()) return;
        refreshAllFn?.();
        setTimeout(() => { if (isEnabled()) refreshAllFn?.(); }, 300); // 채팅 로딩 직후 metadata 반영 지연 대비
    };

    if (event_types.CHAT_CHANGED) eventSource.on(event_types.CHAT_CHANGED, onChatChange);
    if (event_types.GENERATION_ENDED) eventSource.on(event_types.GENERATION_ENDED, onChange);
    if (event_types.GENERATION_STOPPED) eventSource.on(event_types.GENERATION_STOPPED, onChange);

    for (const name of [
        'MESSAGE_RECEIVED', 'MESSAGE_SENT', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_DELETED',
    ]) {
        if (event_types[name]) eventSource.on(event_types[name], onChange);
    }

    // 모듈 on/off 스위치 즉시 반영
    document.addEventListener('pbj:toggle', (e) => {
        if (e.detail?.key !== KEY) return;
        if (e.detail.enabled) {
            syncPollFn?.();
            refreshAllFn?.(true);
        } else {
            syncPollFn?.();
        }
    });
}
