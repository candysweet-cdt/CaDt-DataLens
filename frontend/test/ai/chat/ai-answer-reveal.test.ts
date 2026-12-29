// 用真实浏览器检查 Markdown 重建后的动画相位、内容与退出条件。
// 控制单调时钟，避免等待真实动画结束。
import test from 'node:test';
import {inBrowser} from '../../_helpers/ui-browser.ts';

test('流式正文只复用完全一致的普通块，改写与增强节点重建', t => {
    inBrowser(t, ['src/ai/chat/ai-answer-reveal.ts'], async ({replaceAnswerTail}, check) => {
        const md = document.createElement('div');
        const prefix = '<h2 id="heading">标题</h2>\n<ul>\n<li>一</li>\n</ul>\n';
        md.innerHTML = prefix + '<p>正在</p>';
        const list = md.children[1];
        replaceAnswerTail(md, prefix + '<p>正在输出</p>\n');
        check(md.children[1] === list && md.innerHTML === prefix + '<p>正在输出</p>\n', '普通块及换行');
        replaceAnswerTail(md, '<p>改写 <strong>前文</strong></p>');
        check(md.innerHTML === '<p>改写 <strong>前文</strong></p>', '回改');
        md.innerHTML = '<p><span>动画</span></p>';
        const animated = md.firstChild;
        replaceAnswerTail(md, md.innerHTML + '<p>后文</p>');
        check(md.firstChild !== animated && md.textContent === '动画后文', '动画节点不嵌套');
        const code = '<pre><code class="hljs">abc</code></pre>';
        md.innerHTML = '<div class="ai-code-card"><button>复制</button><div class="ai-code-body">' +
            code + '</div></div>\n<p>旧</p>';
        const copy = md.querySelector('button');
        replaceAnswerTail(md, code + '\n<p>新</p>');
        check(md.querySelector('button') === copy && md.lastElementChild?.textContent === '新', '保留代码工具栏');
        replaceAnswerTail(md, code.replace('abc', 'abcd'));
        check(!md.querySelector('button') && md.textContent === 'abcd', '代码改变时重建');
    });
});

test('正文增量原位渐显，跨帧续播，历史、停止和减弱动效不播放', t => {
    inBrowser(t, ['src/ai/chat/ai-answer-reveal.ts'], async ({revealAnswerTail}, check) => {
        let now = 100;
        Object.defineProperty(performance, 'now', {value: () => now});
        Object.defineProperty(document, 'hidden', {value: false});
        let reduced = false;
        Object.defineProperty(window, 'matchMedia', {value: () => ({matches: reduced})});
        const md = document.createElement('div');
        document.body.append(md);
        function draw(html: string, added: number, streaming = true) {
            md.innerHTML = html;
            const text = md.textContent;
            revealAnswerTail(md, streaming, added);
            check(md.textContent === text, '正文与复制文本完整');
            // 动画按尾部优先创建，按实际阅读顺序核对起始时间。
            return Array.from(md.querySelectorAll('span'), span => span.getAnimations()[0].effect!.getTiming().delay!);
        }
        const prefix = '<strong>建议引入。</strong>';
        check(!draw(prefix, -1).length, '切回已有消息不重播');
        const body = prefix + '该插件在体积、性能和回归测试';
        const delays = draw(body, 14);
        check(delays.length > 2 && delays[0] === 0 && delays[1] > 0, '新增短语错开');
        check(!md.querySelector('strong span'), '旧字不闪动');
        now += 80;
        const next = body + '三方面都符合要求<pre>原样代码</pre>';
        const continued = draw(next, 30);
        check(continued[0] === -80 && Math.max(...continued) <= 240, '续播且不积压');
        check(!md.querySelector('pre span'), '跳过代码块');
        now += 500;
        check(!draw(next, 0, false).length, '完成后不重播');
        draw('', -1);
        draw('你好', 2);
        check(!draw('你好', -1, false).length, '停止立即显示');
        draw('', -1);
        reduced = true;
        check(!draw('不播放', 3).length, '尊重减弱动效');
    });
});
