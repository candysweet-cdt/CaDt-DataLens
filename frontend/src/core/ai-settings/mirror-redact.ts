// mirror-redact.ts：写入 localStorage 的 AI 配置镜像去密钥（纯函数，单一实现）。
//
// apiKey、extraHeaders（Authorization / x-api-key 的常见藏身处）、额度脚本的
// usage.extraFields（cookie / 账号字段）以及代理地址里的 user:pass@ 一律抹掉。
// ai/core/ai-config-model.ts 转出本实现，保持旧 import 面不变。
export function redactAIConfigMirror(text: string): string {
    try {
        const copy = JSON.parse(text);
        for (const profile of copy.profiles || []) {
            profile.apiKey = '';
            if (typeof profile.proxy === 'string' && profile.proxy) {
                profile.proxy = profile.proxy.replace(/\/\/[^@/]*@/, '//');
            }
            if (profile.usage) {
                profile.usage.apiKey = '';
                if (profile.usage.extraFields) profile.usage.extraFields = {};
            }
            if (profile.extraHeaders) delete profile.extraHeaders;
        }
        return JSON.stringify(copy);
    } catch (e) {
        return text;
    }
}
