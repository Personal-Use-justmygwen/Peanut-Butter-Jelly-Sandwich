// plate.js - 설정 패널 UI (접시)
// Tavern Helper 스타일: 위쪽 탭 바(모듈 카테고리) + 선택한 탭의 카드 하나만 표시
// 처음엔 탭 아이콘만 보이고, 아이콘을 누르면 카드가 펼쳐지고, 같은 아이콘을 다시 누르면 접힌다.
// 카드: [제목 / 설명 ........ on/off 스위치] 구분선 [모듈이 채우는 설정 UI(#pbj-panel-모듈이름)]
import { getAllSettings, saveSettings } from './settings.js';

// Tabler 아이콘(outline)을 SVG 로 직접 넣는다. 글자색(currentColor)을 따라가서 탭 색에 맞춰 바뀜.
// paths: <path d="..."> 의 d 값 배열
const tabler = (paths) =>
    `<svg class="pbj-ti" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths.map(d => `<path d="${d}"/>`).join('')}</svg>`;

const ICONS = {
    // brand-peanut
    peanut: tabler(['M15 16.25l-.816 -.36l-.462 -.196c-1.444 -.592 -2 -.593 -3.447 0l-.462 .195l-.817 .359a4.5 4.5 0 1 1 0 -8.49l1.054 .462l.434 .178c1.292 .507 1.863 .48 3.237 -.082l.462 -.195l.817 -.359a4.5 4.5 0 1 1 0 8.49']),
    // bread
    toast: tabler(['M18 4a3 3 0 0 1 2 5.235v8.765a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2v-8.764a3 3 0 0 1 1.824 -5.231h12.176v-.005']),
    // chart-bubble
    crust: tabler([
        'M3 16a3 3 0 1 0 6 0a3 3 0 1 0 -6 0',
        'M14 19a2 2 0 1 0 4 0a2 2 0 1 0 -4 0',
        'M10 7.5a4.5 4.5 0 1 0 9 0a4.5 4.5 0 1 0 -9 0',
    ]),
    // slice
    butter: tabler(['M3 19l15 -15l3 3l-6 6l2 2a14 14 0 0 1 -14 4']),
    // grape
    jelly: tabler([
        'M13 3a14.5 14.5 0 0 0 -1 6',
        'M12 8.9s-2.77 .52 -4.1 -.8s-.8 -4 -.8 -4s2.57 -.53 3.88 .8s1.02 4 1.02 4',
        'M14 19a2 2 0 1 0 -4 0a2 2 0 0 0 4 0',
        'M14 17a2 2 0 1 1 0 -4a2 2 0 0 1 0 4',
        'M10 17a2 2 0 1 1 0 -4a2 2 0 0 1 0 4',
        'M12 13a2 2 0 1 1 0 -4a2 2 0 0 1 0 4',
        'M16 13a2 2 0 1 1 0 -4a2 2 0 0 1 0 4',
        'M8 13a2 2 0 1 1 0 -4a2 2 0 0 1 0 4',
    ]),
};

const MODULES = [
    { key: 'peanut', icon: ICONS.peanut, tab: 'Peanut', title: 'Peanut :: Alter Descriptions', desc: 'Alter Descriptions, Alter Avatars & Persona Alters' },
    { key: 'butter', icon: ICONS.butter, tab: 'Butter', title: 'Butter :: Expressions',        desc: 'Character expressions & standing/VN mode' },
    { key: 'jelly',  icon: ICONS.jelly,  tab: 'Jelly',  title: 'Jelly :: Inline Expressions',  desc: 'Inline expression images inside chat messages' },
    { key: 'toast',  icon: ICONS.toast,  tab: 'Toast',  title: 'Toast :: Binder',              desc: 'Bind theme, connection, background, QR & CSS (applies to this character only)', perTarget: true },
    { key: 'crust',  icon: ICONS.crust,  tab: 'Crust',  title: 'Crust :: Misc Tools',          desc: 'Inspect & manage chat/global variables and prompt injections' },
];

// 하단 안내 문구: 캐릭터별 토글 모듈(perTarget)일 때만 표시
const noteText = (key) => {
    const mod = MODULES.find(m => m.key === key);
    if (mod?.perTarget) return `${mod.tab} is toggled per character and takes effect immediately.`;
    return '';
};

// 선택된 탭 글자색: 테마 강조색 밝기에 따라 흰색/검정 (Tavern Helper 의 getSmartThemeQuoteTextColor 와 같은 역할)
function applyOnAccent(root) {
    try {
        const raw = getComputedStyle(document.documentElement).getPropertyValue('--SmartThemeQuoteColor').trim();
        let r, g, b;
        const hex = raw.match(/^#([0-9a-f]{3}|[0-9a-f]{6})/i);
        if (hex) {
            let h = hex[1];
            if (h.length === 3) h = h.split('').map(c => c + c).join('');
            [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
        } else {
            const m = raw.match(/[\d.]+/g);
            if (!m || m.length < 3) return;
            [r, g, b] = m.slice(0, 3).map(Number);
        }
        const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
        root.style.setProperty('--pbj-on-accent', lum > 0.6 ? '#000' : '#fff');
    } catch { /* 실패하면 CSS 기본값(흰색) */ }
}

export async function servePlate() {
    // 두 번 불려도 서랍이 중복되지 않게 (id 가 겹치면 getElementById 가 첫 번째만 잡음)
    if (document.getElementById('pbj-mods')) return;

    const pantry = getAllSettings();
    let active = MODULES[0]?.key ?? null; // 기본적으로 첫 번째 탭을 펼쳐 둔다

    const tabs = MODULES.map(m => {
        const on = m.perTarget ? false : !!pantry[m.key]?.enabled;
        return `
        <button type="button" role="tab" class="pbj-tab${m.key === active ? ' pbj-tab-active' : ''}${on ? '' : ' pbj-tab-off'}"
                data-pbj-tab="${m.key}" aria-selected="${m.key === active}">
            <span class="pbj-tab-icon">${m.icon}</span><span class="pbj-tab-label">${m.tab}</span>
        </button>`;
    }).join('');

    const cards = MODULES.map(m => {
        const on = m.perTarget ? false : !!pantry[m.key]?.enabled;
        // 각 모듈은 init()에서 이 자리를 자기 설정 UI로 바꿔 넣음
        const placeholder = '아직 설정이 없어요.';
        const inputAttr = m.perTarget ? `data-pbj-target="${m.key}"` : `data-pbj="${m.key}"`;
        return `
        <div class="pbj-mod${m.key === active ? ' pbj-mod-active' : ''}${on ? '' : ' pbj-off'}" data-pbj-card="${m.key}" role="tabpanel">
            <div class="pbj-mod-head">
                <div class="pbj-mod-text">
                    <div class="pbj-head">${m.title}</div>
                    <small class="pbj-desc">${m.desc}</small>
                </div>
                <label class="pbj-switch" title="사용 on/off">
                    <input type="checkbox" ${inputAttr}${on ? ' checked' : ''}>
                    <span class="pbj-slider"></span>
                </label>
            </div>
            <div class="pbj-mod-body" id="pbj-panel-${m.key}"${on ? '' : ' inert'}>
                <small class="pbj-desc">${placeholder}</small>
            </div>
        </div>`;
    }).join('');

    $('#extensions_settings2').append(`
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>PB&J Sandwich 🥪</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div class="pbj-settings pbj-mods" id="pbj-mods">
                <div class="pbj-tabs" role="tablist">${tabs}</div>
                ${cards}
                <small class="pbj-desc pbj-mods-note" id="pbj-mods-note"${active && noteText(active) ? '' : ' style="display:none"'}>${active ? noteText(active) : ''}</small>
            </div>
        </div>
    </div>`);

    const root = document.getElementById('pbj-mods');
    applyOnAccent(root);

    // 탭 전환: 눌린 탭만 열고, 이미 열린 탭을 다시 누르면 닫는다
    const note = root.querySelector('#pbj-mods-note');
    root.querySelectorAll('.pbj-tab').forEach(tab => {
        tab.addEventListener('click', () => {
            const key = tab.dataset.pbjTab;
            active = (active === key) ? null : key;

            root.querySelectorAll('.pbj-tab').forEach(t => {
                const on = t.dataset.pbjTab === active;
                t.classList.toggle('pbj-tab-active', on);
                t.setAttribute('aria-selected', String(on));
            });
            root.querySelectorAll('.pbj-mod').forEach(c => {
                c.classList.toggle('pbj-mod-active', c.dataset.pbjCard === active);
            });

            const text = active ? noteText(active) : '';
            note.textContent = text;
            note.style.display = text ? '' : 'none';
        });
    });

    // 스위치: 설정 저장 + 카드/탭 흐림 표시 갱신 + 모듈에 즉시 반영 알림
    root.querySelectorAll('input[data-pbj]').forEach(input => {
        const key = input.dataset.pbj;
        input.addEventListener('change', () => {
            const checked = input.checked;
            (pantry[key] ??= {}).enabled = checked;
            const card = root.querySelector(`.pbj-mod[data-pbj-card="${key}"]`);
            card.classList.toggle('pbj-off', !checked);
            card.querySelector('.pbj-mod-body').inert = !checked;
            root.querySelector(`.pbj-tab[data-pbj-tab="${key}"]`).classList.toggle('pbj-tab-off', !checked);
            saveSettings();
            document.dispatchEvent(new CustomEvent('pbj:toggle', { detail: { key, enabled: checked } }));
        });
    });
}
