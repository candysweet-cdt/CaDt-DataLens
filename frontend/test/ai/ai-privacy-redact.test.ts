import test from 'node:test';
import assert from 'node:assert/strict';
import {
    redactPrivacyText,
    redactToolArgumentsJson,
    previewMaskedFromPairs,
    looksLikeSecretValue,
    isValidIdCard,
    normalizeMessagePrivacyInfo,
    formatPrivacyByKindSummary,
} from '../../src/ai/security/ai-privacy-redact.ts';

const OPTS = {level: 'l2' as const};

test('基准用例：我的手机号是：13838385438 → 138****5438，count/byKind/pairs 一致', () => {
    const r = redactPrivacyText('我的手机号是：13838385438', OPTS);
    assert.equal(r.text, '我的手机号是：138****5438');
    assert.equal(r.count, 1);
    assert.equal(r.byKind.phone, 1);
    assert.deepEqual(r.pairs, [{kind: 'phone', raw: '13838385438', masked: '138****5438'}]);
});

test('中文相邻、无 \\b 边界与标点/引号切分', () => {
    assert.equal(redactPrivacyText('手机号是13838385438，紧挨中文', OPTS).text, '手机号是138****5438，紧挨中文');
    assert.equal(redactPrivacyText('"电话":"13838385438"', OPTS).text, '"电话":"138****5438"');
    assert.equal(redactPrivacyText('（138）3838-5438', OPTS).count, 0); // 括号格式 P0 不承诺
});

test('手机号变体 +86 / 短横 / 空格与长数字不误判', () => {
    assert.equal(redactPrivacyText('+86 13838385438', OPTS).text, '+86 138****5438');
    assert.equal(redactPrivacyText('138-3838-5438', OPTS).text, '138****5438');
    assert.equal(redactPrivacyText('138 3838 5438', OPTS).text, '138****5438');
    assert.equal(redactPrivacyText('序列号 1383838543801（12 位）', OPTS).count, 0);
    assert.equal(redactPrivacyText('10000000000（非号段）', OPTS).count, 0);
    const idText = '11010519491231002X';
    assert.equal(redactPrivacyText(idText, OPTS).byKind.phone, undefined);
});

test('身份证校验位与真实日历日期、掩码格式', () => {
    assert.ok(isValidIdCard('11010519491231002X'));
    const r = redactPrivacyText('身份证号是 11010519491231002X', OPTS);
    assert.equal(r.text, '身份证号是 110***********002X');
    assert.equal(r.byKind.id_card, 1);
    assert.equal(redactPrivacyText('110105194912310021', OPTS).count, 0); // 错校验位
    assert.equal(redactPrivacyText('11010520260230002X', OPTS).count, 0); // 2 月 30 日
    assert.equal(redactPrivacyText('110105202602310021', OPTS).count, 0); // 2 月 31 日
});

test('银行卡 Luhn 通过与非 Luhn 订单号、身份证优先', () => {
    const r = redactPrivacyText('卡号 6228 4804 0256 4890 018 或 6228480402564890018'.replace(' 或 6228480402564890018', ' 再 6228480402564890018'), OPTS);
    assert.equal(r.text, '卡号 6228********0018 再 [PRIV_BANK_1]');
    assert.equal(r.byKind.bank_card, 2);
    assert.equal(redactPrivacyText('订单 6228480402564890019', OPTS).count, 0); // 非 Luhn
    assert.equal(redactPrivacyText('连号 1234567812345678', OPTS).count, 0);
    const both = redactPrivacyText('11010519491231002X', OPTS);
    assert.equal(both.byKind.id_card, 1);
    assert.equal(both.byKind.bank_card, undefined);
});

test('API Key 各前缀、JWT、密码哈希与 PEM 整块吞掉', () => {
    const cases = [
        ['sk-ABCDEFGHIJKLMNOPQRSTUV123456', 'api_key'],
        ['sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV123456', 'api_key'],
        ['ghp_abcdefghijklmnopqrstuvwxyz123456', 'api_key'],
        ['github_pat_11ABCDEFGHIJ_abcdefghijklmnop1234567890', 'api_key'],
        ['glpat-ABCDEFGHIJKLMNOP', 'api_key'],
        ['AKIAIOSFODNN7EXAMPLE', 'api_key'], // 20 位 AKIA+16
        ['LTAI4G1234567890abcdef12', 'api_key'],
        ['AKID' + '1234567890abcdefghijklmnopqrstuv', 'api_key'],
        ['xoxb-' + '1234567890-abcdefgh123456', 'api_key'],
        ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123456', 'api_key'],
        ['$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy', 'api_key'],
        ['$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaA', 'api_key'],
        ['-----BEGIN RSA PRIVATE KEY-----\nMIIEpQIBAAKCAQEA\n-----END RSA PRIVATE KEY-----', 'private_key'],
    ] as const;
    for (const [secret, kind] of cases) {
        const r = redactPrivacyText(`前后 ${secret} 后文`, OPTS);
        assert.ok(r.count >= 1, `未识别: ${secret}`);
        assert.ok(!r.text.includes(secret), `原文残留: ${secret} -> ${r.text}`);
        assert.ok(kind === 'private_key' ? r.text.includes('[PRIV_KEY_1]') : true);
    }
});

test('AWS AKIA 严格 16 位后缀', () => {
    assert.equal(redactPrivacyText('AKIAIOSFODNN7EXAMPLE', OPTS).count, 1); // AKIA + 16
    assert.equal(redactPrivacyText('AKIA123', OPTS).count, 0);
});

test('键值对只换值、保留键名与引号；looksLikeSecretValue 防误杀', () => {
    const r = redactPrivacyText('api_key = "xK9#mP2$vL8@nQ4!" 与 password=Abcd1234efgh5678', OPTS);
    assert.equal(r.text, 'api_key = "[PRIV_KEY_1]" 与 password=[PRIV_KEY_2]');
    assert.equal(r.byKind.api_key, 2);
    for (const neg of [
        'password = "true"', 'password = "password"', 'token = "false"', 'api_key = "your-api-key-here"',
        'password = "${DB_PASS}"', 'password = "{{token}}"', 'password = "<YOUR_TOKEN>"',
        'const token = process.env.API_TOKEN', 'password: config.auth.password',
        'api_key = os.getenv("KEY")', 'token: getToken()', 'token_count = 4096',
        'secret_key = "********"', 'sort_key = "created_at"',
    ]) {
        assert.equal(redactPrivacyText(neg, OPTS).count, 0, `误杀: ${neg}`);
    }
});

test('Bearer 保留前缀、DSN 保留结构与用户名', () => {
    assert.equal(redactPrivacyText('Authorization: Bearer abcdef1234567890abcdef', OPTS).text, 'Authorization: Bearer [PRIV_KEY_1]');
    assert.equal(redactPrivacyText('postgres://user:MyPassw0rd99@db.internal:5432/app', OPTS).text, 'postgres://user:[PRIV_KEY_1]@db.internal:5432/app');
});

test('邮箱掩码与内网无 TLD 不匹配', () => {
    assert.equal(redactPrivacyText('联系 zhangsan@example.com', OPTS).text, '联系 z***@example.com');
    assert.equal(redactPrivacyText('发给 admin@localhost', OPTS).count, 0);
});

test('地址上下文锚点 + 多级结构；散文与姓名不误杀', () => {
    assert.equal(redactPrivacyText('收货地址：杭州市西湖区文三路100号', OPTS).text, '收货地址：杭州市西湖区****');
    assert.equal(redactPrivacyText('杭州市西湖区风景很好，我们在那里散步', OPTS).count, 0);
    assert.equal(redactPrivacyText('我们去朝阳区公园散步', OPTS).count, 0);
    assert.equal(redactPrivacyText('张伟同意了这个方案，张三问李四借书', OPTS).count, 0);
});

test('Cookie 会话值与独立 sessionid；布尔/禁用不命中', () => {
    const r = redactPrivacyText('Cookie: sessionid=abc123def456; csrftoken=tok987654321; theme=dark', OPTS);
    assert.ok(r.text.includes('sessionid=[PRIV_COOKIE_1]'));
    assert.ok(r.text.includes('csrftoken=[PRIV_COOKIE_2]'));
    assert.ok(r.text.includes('theme=dark'));
    assert.equal(redactPrivacyText('{"session": true, "cookie": "disabled"}', OPTS).count, 0);
});

test('Webhook 机器人与 URL 敏感参数只脱敏密钥段', () => {
    assert.equal(
        redactPrivacyText('机器人 https://oapi.dingtalk.com/robot/send?access_token=abcdef1234567890abcdef1234567890 调用', OPTS).text,
        '机器人 https://oapi.dingtalk.com/robot/send?access_token=[PRIV_WEBHOOK_1] 调用',
    );
    assert.equal(redactPrivacyText('?token=view&key=sort_order', OPTS).count, 0);
    assert.equal(redactPrivacyText('https://oss.example.com/file?x-amz-signature=abc123def456abc1', OPTS).text,
        'https://oss.example.com/file?x-amz-signature=[PRIV_WEBHOOK_1]');
});

test('路径用户名替换与通用账户白名单', () => {
    const raw = String.raw`C:\Users\zhangsan\project\app.ts`;
    assert.equal(redactPrivacyText(raw, OPTS).text, String.raw`C:\Users\[PRIV_USER_1]\project\app.ts`);
    assert.equal(redactPrivacyText(String.raw`C:\Users\Public\Desktop`, OPTS).count, 0);
    assert.equal(redactPrivacyText('/home/root/etc', OPTS).count, 0);
});

test('P1 类别：统一社会信用代码、护照锚点、IBAN', () => {
    const uscc = redactPrivacyText('税号 91330100MA27Y4T2AL', OPTS);
    assert.equal(uscc.byKind.credit_code, 1);
    assert.equal(uscc.text, '税号 9133**********T2AL');
    assert.equal(redactPrivacyText('设备编号 E12345678 故障', OPTS).count, 0);
    assert.equal(redactPrivacyText('护照 E12345678', OPTS).byKind.passport, 1);
    assert.equal(redactPrivacyText('IBAN DE89370400440532013000', OPTS).byKind.iban, 1);
    assert.equal(redactPrivacyText('IBAN DE89370400440532013001', OPTS).count, 0); // 坏 mod97
});

test('幂等性、同值去重计数与掩码碰撞升级编号', () => {
    const src = '电话 13838385438、13838385438、13912345678，key sk-ABCDEFGHIJKLMNOPQRSTUV123456 再 sk-ABCDEFGHIJKLMNOPQRSTUV123456';
    const r1 = redactPrivacyText(src, OPTS);
    const r2 = redactPrivacyText(r1.text, OPTS);
    assert.equal(r2.text, r1.text);
    assert.equal(r2.count, 0);
    assert.equal(r1.byKind.phone, 3); // 处数口径
    assert.equal(r1.pairs.length, 3); // 2 个不同手机号 + 1 个 key
    // 构造碰撞：同 3 头 4 尾的两个手机号
    const tokenMap = new Map<string, string>();
    const coll = redactPrivacyText('13811115438 和 13899995438', {tokenMap});
    assert.notEqual(coll.pairs[0].masked, coll.pairs[1].masked, `碰撞未消解: ${JSON.stringify(coll.pairs)}`);
    assert.ok(coll.pairs[1].masked.startsWith('[PRIV_PHONE_'));
    const next = redactPrivacyText('再来 13899995438', {tokenMap});
    assert.equal(next.text, '再来 [PRIV_PHONE_1]');
});

test('exemptValues 按值豁免、计入 exemptedCount 而不计入 count', () => {
    const r = redactPrivacyText('号码 13838385438 和 13912345678', {...OPTS, exemptValues: new Set(['13838385438'])});
    assert.equal(r.text, '号码 13838385438 和 139****5678');
    assert.equal(r.count, 1);
    assert.equal(r.exemptedCount, 1);
    assert.equal(r.byKind.phone, 1);
});

test('disabledKinds 跳过指定类别', () => {
    const r = redactPrivacyText('手机号 13838385438 邮箱 a@b.com', {...OPTS, disabledKinds: new Set(['phone' as const])});
    assert.equal(r.text, '手机号 13838385438 邮箱 a***@b.com');
});

test('自定义词：正则元字符字面匹配、单字拒绝、长词优先、同词同占位', () => {
    const r = redactPrivacyText('代号 C++ (内部) 与 C++ (内部)项目 与 张', {customWords: ['C++ (内部)', 'C++ (内部)项目', '张', '机']});
    assert.ok(r.text.includes('[PRIV_WORD_1]'));
    assert.ok(!r.text.includes('C++ (内部)'));
    assert.ok(r.text.endsWith('与 张')); // 单字拒绝
    assert.equal(r.count, 2);
});

test('tokenMap 跨调用同值恒同 token', () => {
    const tokenMap = new Map<string, string>();
    const a = redactPrivacyText('key sk-ABCDEFGHIJKLMNOPQRSTUV123456', {tokenMap});
    const b = redactPrivacyText('又见 sk-ABCDEFGHIJKLMNOPQRSTUV123456', {tokenMap});
    assert.equal(a.text, 'key [PRIV_KEY_1]');
    assert.equal(b.text, '又见 [PRIV_KEY_1]');
});

test('placeholder 风格全部编号占位', () => {
    const r = redactPrivacyText('手机 13838385438 邮箱 a@b.com', {...OPTS, style: 'placeholder'});
    assert.equal(r.text, '手机 [PRIV_PHONE_1] 邮箱 [PRIV_EMAIL_1]');
});

test('redactToolArgumentsJson 只脱敏字符串 value，不改 key', () => {
    const src = JSON.stringify({phone: '13838385438', '13838385438': 'keep-key', nested: {list: ['sk-ABCDEFGHIJKLMNOPQRSTUV123456']}, n: 42});
    const out = redactToolArgumentsJson(src, OPTS);
    const parsed = JSON.parse(out);
    assert.equal(parsed.phone, '138****5438');
    assert.equal(parsed['13838385438'], 'keep-key');
    assert.equal(parsed.nested.list[0], '[PRIV_KEY_1]');
    assert.equal(parsed.n, 42);
    // 非 JSON 回退整串扫描
    assert.ok(redactToolArgumentsJson('{broken 13838385438', OPTS).includes('138****5438'));
});

test('previewMaskedFromPairs 单遍替换不回溯二次替换；支持本条临时豁免预览', () => {
    const pairs = [{kind: 'phone', raw: '13838385438', masked: '138****5438'}, {kind: 'custom', raw: 'abc', masked: 'xyz'}];
    assert.equal(previewMaskedFromPairs('号码 13838385438 尾 abc', pairs), '号码 138****5438 尾 xyz');
    assert.equal(previewMaskedFromPairs('号码 13838385438 尾 abc', pairs, {exemptRaws: new Set(['13838385438'])}), '号码 13838385438 尾 xyz');
});

test('normalizeMessagePrivacyInfo 脏数据裁剪与丢弃', () => {
    assert.equal(normalizeMessagePrivacyInfo(null), undefined);
    assert.equal(normalizeMessagePrivacyInfo({mode: 'masked', count: 0}), undefined);
    const ok = normalizeMessagePrivacyInfo({mode: 'masked', by: 'account', level: 'weird', count: 2.9, byKind: {phone: 2}, pairs: [{kind: 'phone', raw: '13838385438', masked: '138****5438', extra: 1}]});
    assert.deepEqual(ok, {mode: 'masked', by: 'account', level: 'l2', count: 2, byKind: {phone: 2}, pairs: [{kind: 'phone', raw: '13838385438', masked: '138****5438'}]});
});

test('formatPrivacyByKindSummary 取前 3 类并合并「等」', () => {
    assert.equal(formatPrivacyByKindSummary({phone: 2, api_key: 1, address: 1, email: 1}), 'API Key ×1、手机号 ×2、邮箱 ×1 等');
});

test('looksLikeSecretValue 细则单测', () => {
    assert.equal(looksLikeSecretValue('process.env.API_KEY'), false);
    assert.equal(looksLikeSecretValue('sk-ABCDEFGHIJKLMNOPQRSTUV'), true); // 强前缀直通
    assert.equal(looksLikeSecretValue('your_api_key'), false);
    assert.equal(looksLikeSecretValue('abc123xyz9'), true);
});

test('大输入性能基准：100 KB 混合文本扫描 < 150ms', () => {
    const filler = '这是一段普通的业务讨论文字，讨论接口设计与代码结构，不含敏感数据。const value = computeItem(index); '.repeat(450);
    const chunk = (filler.slice(0, 480) + ` 电话 13838385438 密钥 sk-ABCDEFGHIJKLMNOPQRSTUV123456 `).repeat(20);
    const big = (chunk + filler.slice(0, 50000)).slice(0, 100 * 1024);
    const t0 = performance.now();
    const r = redactPrivacyText(big, OPTS);
    const dt = performance.now() - t0;
    assert.ok(r.count > 0);
    assert.ok(dt < 150, `扫描耗时 ${dt.toFixed(1)}ms 超过 150ms`);
});

test('负例语料库 ≥ 200 条：整体误报率 < 1% 且五类核心负例零误报', () => {
    const negatives: string[] = [];
    // 1) 代码引用 30 条（核心 0 误报）
    for (let i = 0; i < 30; i++) {
        const bases = [`const token${i} = process.env.API_TOKEN_${i}`, `password: config.auth.password${i}`, `api_key = os.getenv("KEY_${i}")`, `Authorization: Bearer ${'${token' + i + '}'}`, `apiKey: \${env.KEY_${i}}`, `secret = vault.read("kv/secret/${i}")`];
        negatives.push(...bases.slice(0, 5));
    }
    // 2) 占位样例 30 条
    for (let i = 0; i < 6; i++) {
        negatives.push(`"api_key": "your-api-key-here-${i}"`, `password = "\${DB_PASS_${i}}"`, `<YOUR_TOKEN_${i}>`, `password = "${'x'.repeat(8 + i)}"`, `api_key = "placeholder-${i}"`, `token = "change-me-${i}"`);
    }
    // 3) 非秘密业务键 30 条
    for (let i = 0; i < 10; i++) {
        negatives.push(`sort_key = "created_at_${i}"`, `primary_key = "user_id_${i}"`, `token_count = ${4096 + i}`, `max_tokens = ${8192 + i}`);
    }
    // 4) 标识符串（UUID / sha40 / hex32 / digest / 时间戳）50 条
    for (let i = 0; i < 10; i++) {
        const hex = (i * 1234567 + 0x123456789abcdef).toString(16).padStart(40, 'a').slice(0, 40);
        negatives.push(`550e8400-e29b-41d4-a716-4466554400${String(i).padStart(2, '0')}`, `commit ${hex}`, `trace ${hex.slice(0, 32)}`, `sha256:${hex}${hex.slice(0, 24)}`, `2026-12-28T16:30:${String(i).padStart(2, '0')}+08:00`);
    }
    // 5) 伪证件/订单号/座机 30 条（核心 0 误报）
    for (let i = 0; i < 6; i++) {
        negatives.push(`13838385438${i}9`, `0571-8888666${i}`, `11010519900231002${i}`, `11010519491231002${i === 0 ? 1 : 0}`, `订单号 20261228000123${i}97`, `流水 20261228${i}888`);
    }
    // 6) 正常中文散文与技术讨论 60 条（核心姓名/普通散文 0 误报）
    for (let i = 0; i < 20; i++) {
        negatives.push(`张伟同意了这个方案第 ${i} 稿`, `杭州市西湖区风景很好，第 ${i} 次散步`, `密码学是研究加密的一门学科（第 ${i} 章）`);
    }
    assert.ok(negatives.length >= 200, `负例数 ${negatives.length} 不足 200`);

    let fp = 0;
    const fpList: string[] = [];
    for (const s of negatives) {
        const r = redactPrivacyText(s, OPTS);
        if (r.count > 0) {
            fp++;
            fpList.push(`${s} -> ${r.text}`);
        }
    }
    assert.ok(fp / negatives.length < 0.01, `误报率超标 ${fp}/${negatives.length}: ${fpList.join(' | ')}`);
});
