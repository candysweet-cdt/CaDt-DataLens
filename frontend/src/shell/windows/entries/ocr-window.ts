// 截图文字识别的结果窗入口：从 URL 查询串取 token，装配结果页（文本经绑定取，见 capture/ocr/）。
// 这是不透明窗口，启动占位由只读窗口套件自己管：结果页挂上去之后才移除。
import {launchReadOnlyWindow} from './read-only.ts';
import {createCaptureOcrResult} from '../../../capture/ocr/capture-ocr-result.ts';
import {ocrTokenFromSearch} from '../../../capture/capture-frame.ts';
import '../../../styles/components/inputs.css';
import '../../../styles/windows/ocr.css';

launchReadOnlyWindow('文字识别', async ({backend, lifetime}, close) => {
	// 标题旁写明这次识别发往了哪家（与工具条按钮的提示同一个来源）。
	const settings = await backend.GetScreenCaptureSettings().catch(() => null);
	const result = createCaptureOcrResult({
		backend, doc: document, token: ocrTokenFromSearch(location.search), backendLabel: settings?.ocrBackend || '', close,
	});
	lifetime.add(result.dispose);
	try {
		await result.ready;
	} catch (error) {
		// 取不到文本（token 不对 / 结果已被淘汰 / 绑定出错）：留一句提示就关掉。
		console.warn('识别结果加载失败', error);
		window.setTimeout(close, 800);
	}
});
