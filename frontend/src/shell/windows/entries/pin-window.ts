// 贴图窗入口（钉在桌面）：从 URL 查询串取 token，装配贴图页；图取到之后宿主才显示本窗口。
// 贴图页自己不显示任何启动占位（透明窗口，取图失败就关窗），所以这里不依赖 #view-start 的提示。
import {launchReadOnlyWindow} from './read-only.ts';
import {createCapturePin} from '../../../capture/pin/capture-pin.ts';
import {pinTokenFromSearch} from '../../../capture/capture-frame.ts';
import '../../../styles/windows/capture.css';
import '../../../styles/windows/pin.css';

launchReadOnlyWindow('贴图', async ({backend, lifetime}, close) => {
	const pin = createCapturePin({backend, doc: document, win: window, token: pinTokenFromSearch(location.search), close});
	lifetime.add(pin.dispose);
	try {
		await pin.ready;
	} catch (error) {
		// 取不到图（token 不对 / 图已被释放 / 路由出错）：这扇透明窗留着只会拦鼠标，关掉它。
		console.warn('贴图加载失败', error);
		window.setTimeout(close, 800);
	}
});
