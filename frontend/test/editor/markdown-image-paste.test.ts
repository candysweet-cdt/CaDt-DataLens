import assert from 'node:assert/strict';
import test from 'node:test';
import {markdownImageExtOf, markdownImageName, planMarkdownImageSave, sanitizeMarkdownImageDir} from '../../src/editor/views/markdown-image-paste.ts';

test('mime 归一扩展名', () => {
    assert.equal(markdownImageExtOf('image/png'), 'png');
    assert.equal(markdownImageExtOf('image/jpeg'), 'jpg');
    assert.equal(markdownImageExtOf('image/svg+xml'), 'svg');
    assert.equal(markdownImageExtOf('image/webp'), 'webp');
    assert.equal(markdownImageExtOf(''), 'png');
    assert.equal(markdownImageExtOf('image/未知类型!!'), 'png');
});

test('文件名带时间戳与短随机', () => {
    const name = markdownImageName(new Date(2026, 11, 8, 13, 5, 9));
    assert.match(name, /^图片-20261208-130509-[0-9a-z]{4}$/);
    assert.match(markdownImageName(), /^图片-\d{8}-\d{6}-[0-9a-z]{4}$/);
});

test('子目录清洗：去首尾分隔符、剥 .. 与盘符，空回默认', () => {
    assert.equal(sanitizeMarkdownImageDir('assets'), 'assets');
    assert.equal(sanitizeMarkdownImageDir('/assets/'), 'assets');
    assert.equal(sanitizeMarkdownImageDir('assets\\img'), 'assets/img');
    assert.equal(sanitizeMarkdownImageDir('../逃逸'), '逃逸');
    assert.equal(sanitizeMarkdownImageDir('C:/abs'), 'abs');
    assert.equal(sanitizeMarkdownImageDir('..'), 'assets');
    assert.equal(sanitizeMarkdownImageDir(''), 'assets');
    assert.equal(sanitizeMarkdownImageDir('  ', 'images'), 'images');
});

test('文档子目录：相对 / 绝对引用，Windows 反斜杠落盘', () => {
    const plan = planMarkdownImageSave({
        location: 'doc', style: 'relative',
        docPath: 'D:\\笔记\\README.md', appDataDir: 'C:\\AppData\\Cadt', subdir: 'assets', name: '图片-1.png',
    });
    assert.deepEqual(plan, {fsPath: 'D:\\笔记\\assets\\图片-1.png', mdPath: 'assets/图片-1.png'});
    const absolute = planMarkdownImageSave({
        location: 'doc', style: 'absolute',
        docPath: 'D:\\笔记\\README.md', appDataDir: 'C:\\AppData\\Cadt', subdir: 'assets/img', name: '图片-2.png',
    });
    assert.deepEqual(absolute, {fsPath: 'D:\\笔记\\assets\\img\\图片-2.png', mdPath: 'D:/笔记/assets/img/图片-2.png'});
    // 文档路径用正斜杠时落盘也跟随
    const posix = planMarkdownImageSave({
        location: 'doc', style: 'relative',
        docPath: 'D:/笔记/README.md', appDataDir: '', subdir: 'assets', name: 'a.png',
    });
    assert.deepEqual(posix, {fsPath: 'D:/笔记/assets/a.png', mdPath: 'assets/a.png'});
});

test('AppData：强制绝对引用；文档无路径时退回 AppData', () => {
    const plan = planMarkdownImageSave({
        location: 'appdata', style: 'relative',
        docPath: 'D:\\笔记\\README.md', appDataDir: 'C:\\AppData\\Cadt', subdir: 'assets', name: 'a.png',
    });
    assert.deepEqual(plan, {fsPath: 'C:\\AppData\\Cadt\\md-images\\a.png', mdPath: 'C:/AppData/Cadt/md-images/a.png'});
    // 文档未保存 → 即便选了文档子目录也退回 AppData
    const fallback = planMarkdownImageSave({
        location: 'doc', style: 'relative',
        docPath: '', appDataDir: 'C:\\AppData\\Cadt', subdir: 'assets', name: 'a.png',
    });
    assert.deepEqual(fallback, {fsPath: 'C:\\AppData\\Cadt\\md-images\\a.png', mdPath: 'C:/AppData/Cadt/md-images/a.png'});
    // AppData 取不到 → undefined（调用方提示）
    assert.equal(planMarkdownImageSave({
        location: 'appdata', style: 'relative',
        docPath: '', appDataDir: '', subdir: 'assets', name: 'a.png',
    }), undefined);
    // 空文件名 → undefined
    assert.equal(planMarkdownImageSave({
        location: 'doc', style: 'relative',
        docPath: 'D:\\笔记\\README.md', appDataDir: 'C:\\AppData', subdir: 'assets', name: '',
    }), undefined);
});
