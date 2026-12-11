// settings.js - 설정 저장/불러오기
import { extension_settings } from '../../../../extensions.js';
import { saveSettingsDebounced } from '../../../../../script.js';

export const EXT = 'pbj-sandwich';

const DEFAULTS = {
    peanut: { enabled: true },
    butter: { enabled: true },
    jelly:  { enabled: false },
    toast:  { enabled: true },
    crust:  { enabled: true },
};

export function loadSettings() {
    extension_settings[EXT] = extension_settings[EXT] || {};
    const root = extension_settings[EXT];
    for (const [k, v] of Object.entries(DEFAULTS)) {
        root[k] = { ...v, ...root[k] };
    }
}

export function getAllSettings() {
    return extension_settings[EXT];
}

export function saveSettings() {
    saveSettingsDebounced();
}
