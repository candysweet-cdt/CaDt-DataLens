// capture-ocr-result.ts：截图文字识别的结果页——一段可编辑的文本，复制 / 保存 / 关闭。
//
// 文本经绑定按 token 从引擎的结果仓取（capture-frame.ts 的 ocrTokenFromSearch）；改了可以直接复制走。
// Esc 不自挂监听：整个结果页经 core/ui/public.ts 的 attachDismissibleLayer 登记进弹层栈（overlay-esc-guard 口径）。
// 保存走通用的另存对话框 + 写文件绑定；路径只从原生对话框来，页面不自己拼。

import type {Backend} from '../../types/backend.d.ts';
import {attachDismissibleLayer, createButton, createTextarea} from '../../core/ui/public.ts';
import {copyTextToClipboard} from '../../core/clipboard.ts';
import {el} from '../../core/dom.ts';

export interface CaptureOcrResultDeps {
	backend: Backend;
	doc: Document;
	/** 识别结果 token（入口从 URL 查询串里取）；形状不对时为 null，页面报错后关窗。 */
	token: string | null;
	/** 这次识别用的后端（「来源/工具」），显示在标题旁；不知道就不显示。 */
	backendLabel?: string;
	/** 关掉本窗口。 */
	close: () => void;
}

export interface CaptureOcrResult {
	/** 文本取到之后落定；失败时 reject，调用方负责提示与关窗。 */
	ready: Promise<void>;
	dispose: () => void;
}

/** 默认文件名：截图文字-年月日-时分秒.txt。 */
export function ocrFileName(now: Date): string {
	const pad = (n: number): string => String(n).padStart(2, '0');
	return '截图文字-' + now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate())
		+ '-' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds()) + '.txt';
}

/** 把识别结果存成 .txt：另存对话框取消时返回 false；返回 true 表示已写盘。路径只来自对话框。 */
export async function saveOcrText(backend: Backend, text: string, now: Date): Promise<boolean> {
	const path = await backend.ShowSaveFileDialog('保存识别结果', ocrFileName(now), '*.txt');
	if (!path) return false;
	await backend.SaveFile(path, text, 'LF', false, 'utf-8');
	return true;
}

/** 字数按码点数（「已复制 N 字」）：`.length` 数的是 UTF-16 码元，一个 emoji / 生僻字算两个。 */
export function charCount(text: string): number {
	return [...text].length;
}

export function createCaptureOcrResult(deps: CaptureOcrResultDeps): CaptureOcrResult {
	const doc = deps.doc;
	const backend = deps.backend;
	const ac = new AbortController();
	let disposed = false;
	const root = el('div', 'ocr-root');
	// 顶栏：标题 + 后端来源 + 动作；整条是原生窗口拖动区（--wails-draggable），按钮自己接点击。
	const bar = el('header', 'ocr-bar');
	const source = el('span', 'ocr-source');
	source.textContent = deps.backendLabel ?? '';
	source.hidden = !deps.backendLabel;
	const actions = el('div', 'ocr-actions');
	// data-esc-local：改着文字时 Esc 归输入框（元素级语义），不会把整扇结果窗关掉、改动全丢。
	const text = createTextarea({className: 'ocr-text', spellcheck: false, attrs: {'aria-label': '识别结果', 'data-esc-local': ''}});
	const input = text.control as HTMLTextAreaElement;
	const status = el('span', 'ocr-status');
	status.setAttribute('role', 'status');
	bar.append(el('strong', 'ocr-title', '文字识别'), source, actions);
	root.append(bar, text.element, status);
	doc.body.appendChild(root);

	function flash(message: string): void {
		status.textContent = message;
	}

	async function copy(): Promise<void> {
		const value = input.value;
		if (!value.trim()) {
			flash('没有可复制的文字');
			return;
		}
		try {
			// copyTextToClipboard 不抛错、只返回有没有写进去：得看返回值，不然写失败了也提示「已复制」。
			const ok = await copyTextToClipboard(value, {goCopy: (copied) => backend.CopyText(copied)});
			if (ok) flash('已复制 ' + charCount(value) + ' 字');
			else {
				console.warn('复制识别结果失败：剪贴板不可用');
				flash('复制失败');
			}
		} catch (err) {
			// 忽略原因：个别环境不给写剪贴板，在状态栏说一声即可
			console.warn('复制识别结果失败', err);
			flash('复制失败');
		}
	}

	async function save(button: HTMLButtonElement): Promise<void> {
		const value = input.value;
		if (!value.trim()) {
			flash('没有可保存的文字');
			return;
		}
		button.disabled = true;
		try {
			flash(await saveOcrText(backend, value, new Date()) ? '已保存' : '已取消保存');
		} catch (err) {
			console.warn('保存识别结果失败', err);
			flash('保存失败：' + (err instanceof Error ? err.message : String(err)));
		} finally {
			button.disabled = false;
		}
	}

	const saveButton = createButton({label: '保存', size: 'sm', onClick: () => void save(saveButton)});
	const copyButton = createButton({label: '复制', size: 'sm', onClick: () => void copy()});
	actions.append(copyButton, saveButton, createButton({label: '关闭', size: 'sm', onClick: deps.close}));
	// 快捷键：Ctrl / Cmd + S 保存；Ctrl / Cmd + C 在焦点不在文本框里时复制全部（在文本框里是原生的复制选区，不拦）。
	doc.addEventListener('keydown', (e) => {
		const event = e as KeyboardEvent;
		if (event.isComposing || !(event.ctrlKey || event.metaKey)) return;
		const key = event.key.toLowerCase();
		if (key === 's') {
			event.preventDefault();
			void save(saveButton);
		} else if (key === 'c' && doc.activeElement !== input) {
			event.preventDefault();
			void copy();
		}
	}, {signal: ac.signal});
	input.addEventListener('input', () => flash(''), {signal: ac.signal});
	// Esc 由弹层栈分发到这里：关窗。
	const layerAbort = new AbortController();
	attachDismissibleLayer({id: 'capture-ocr', kind: 'popover', element: root, close: deps.close}, layerAbort.signal);

	async function load(): Promise<void> {
		if (!deps.token) throw new Error('缺少识别结果的标识，没法取文本');
		const value = await backend.ScreenCaptureOCRText(deps.token);
		if (disposed) return;
		input.value = value;
		flash(value ? charCount(value) + ' 字' : '没有识别到文字');
	}

	return {
		ready: load(),
		dispose: () => {
			disposed = true;
			ac.abort();
			layerAbort.abort();
			root.remove();
		},
	};
}
