// 截图遮罩窗入口：每块显示器一扇，只显示冻结帧并处理选区与标注。
// 页面启动后向 Go 报 booted 换回本窗口名，之后只认发给自己的 capture-frame；
// 帧画好再报 painted，Go 收齐各屏的 painted 才统一显示（不会「主屏已冻结、副屏还在跳」）。
import {launchReadOnlyWindow} from './read-only.ts';
import {createCaptureOverlay} from '../../../capture/capture-overlay.ts';
import '../../../styles/components/inputs.css';
import '../../../styles/windows/capture.css';

launchReadOnlyWindow('截图', async ({backend, lifetime}) => {
    // 遮罩窗是透明窗口：第一帧出来之前什么都不画（透出真实桌面），所以这里不再压窗口背景色——
    // 帧由遮罩页铺满，页面底色保持透明（见 capture.css 顶部）。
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
