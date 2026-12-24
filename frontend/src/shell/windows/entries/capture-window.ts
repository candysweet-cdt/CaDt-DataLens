// 截图遮罩窗入口：每块显示器一扇，只显示冻结帧并处理选区与标注。
// 页面启动后向 Go 报 booted 换回本窗口名，之后只认发给自己的 capture-frame；
// 帧画好再报 painted，Go 收齐各屏的 painted 才统一显示（不会「主屏已冻结、副屏还在跳」）。
import {launchReadOnlyWindow} from './read-only.ts';
import {createCaptureOverlay} from '../../../capture/capture-overlay.ts';
import '../../../styles/windows/capture.css';

launchReadOnlyWindow('截图', async ({backend, lifetime}) => {
    // 遮罩在帧画好之前是纯黑：窗口背景也设成黑，免得首帧前闪一下主题色。
    void backend.SetWindowBg(0, 0, 0).catch((e: unknown) => console.warn('设置遮罩背景失败', e));
    const overlay = createCaptureOverlay({
        backend,
        doc: document,
        win: window,
        // v3 的窗口事件是全窗口广播，事件桥不按 sender 过滤：由遮罩页按载荷里的 target 自校验。
        onFrame: (cb) => lifetime.appEvents.onApp('capture-frame', (payload: unknown) => cb(payload)),
        // 选区持有权广播（全局只允许一个选区，先起手屏锁定）：按 sessionId 自校验。
        onOwner: (cb) => lifetime.appEvents.onApp('capture-owner', (payload: unknown) => cb(payload)),
    });
    lifetime.add(overlay.dispose);
    await overlay.start();
});
