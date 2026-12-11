// butterknife.js - 생성 직전 인터셉터(pbjInterceptor) 등록 및 순차 실행
const interceptors = [];

export function registerInterceptor(fn) {
    if (typeof fn === 'function' && !interceptors.includes(fn)) {
        interceptors.push(fn);
    }
}

export async function runInterceptors(chat, contextSize, abort, type) {
    for (const fn of interceptors) {
        try {
            await fn(chat, contextSize, abort, type);
        } catch (err) {
            console.error('[PB&J] interceptor failed', err);
        }
    }
}
