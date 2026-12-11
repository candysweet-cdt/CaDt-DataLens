// pdf-compat.mjs：补齐 pdf.js 6.x 依赖的较新运行时 API。
// 背景（2026-12 实机）：WebView2 的 Chromium 版本可能落后于 pdf.js 的要求，
// 首帧渲染即抛 "this[#Wa].getOrInsertComputed is not a function"。
// 只「缺失才装」，不覆盖已有实现；主线程与 worker 是两个独立全局环境，各加载一份。

const defineMethod = (target, name, value) => {
    if (!target || typeof target[name] === 'function') return;
    Object.defineProperty(target, name, {value, writable: true, configurable: true});
};

// Map/WeakMap 的 upsert 提案（getOrInsert / getOrInsertComputed）
const installUpsert = (Ctor) => {
    if (typeof Ctor !== 'function' || !Ctor.prototype) return;
    defineMethod(Ctor.prototype, 'getOrInsert', function getOrInsert(key, value) {
        if (this.has(key)) return this.get(key);
        this.set(key, value);
        return value;
    });
    defineMethod(Ctor.prototype, 'getOrInsertComputed', function getOrInsertComputed(key, callbackfn) {
        if (typeof callbackfn !== 'function') {
            throw new TypeError('getOrInsertComputed: callback is not callable');
        }
        if (this.has(key)) return this.get(key);
        const value = callbackfn(key);
        this.set(key, value);
        return value;
    });
};
installUpsert(globalThis.Map);
installUpsert(globalThis.WeakMap);

if (typeof Promise.withResolvers !== 'function') {
    defineMethod(Promise, 'withResolvers', function withResolvers() {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
            resolve = res;
            reject = rej;
        });
        return {promise, resolve, reject};
    });
}

// Uint8Array 的 base16 / base64 提案（toHex / toBase64 / fromBase64）
if (typeof Uint8Array.prototype.toHex !== 'function') {
    defineMethod(Uint8Array.prototype, 'toHex', function toHex() {
        let out = '';
        for (let i = 0; i < this.length; i += 1) out += this[i].toString(16).padStart(2, '0');
        return out;
    });
}

if (typeof Uint8Array.prototype.toBase64 !== 'function') {
    defineMethod(Uint8Array.prototype, 'toBase64', function toBase64(options) {
        let binary = '';
        for (let i = 0; i < this.length; i += 1) binary += String.fromCharCode(this[i]);
        let out = btoa(binary);
        if (options && options.alphabet === 'base64url') {
            out = out.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        } else if (options && options.omitPadding) {
            out = out.replace(/=+$/, '');
        }
        return out;
    });
}

if (typeof Uint8Array.fromBase64 !== 'function') {
    defineMethod(Uint8Array, 'fromBase64', function fromBase64(text, options) {
        let input = String(text);
        if (options && options.alphabet === 'base64url') input = input.replace(/-/g, '+').replace(/_/g, '/');
        const binary = atob(input);
        const out = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
        return out;
    });
}
