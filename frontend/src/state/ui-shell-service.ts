// state/ui-shell-service.ts：宿主 UI 基础设施的唯一入口。
//
// 承担三样东西，都是「谁都可以读、但只该有一份」的宿主资源：
//   · els        —— DOM 引用表（dom-refs.ts 建立）
//   · rt         —— Wails 运行时（浏览器 mock 下为空）
//   · fonts      —— 字体表（UI / CJK / 等宽三套）
//   · iconSvg    —— 图标工厂（core/icons.ts）
//
// 判据（按 core/service.ts 注释里的口径）：这属于「分类打包」而非「状态拥有」——
// 它们本来就是只读引用，收成服务的收益是「一个稳定的接口 + 可替换实现」，
// 不是「把状态搬过来」。收益诚实标注，避免高估。
import type {Service} from '../core/service.ts';

/** 字体表项（与 main.js 的 uiFonts / cjkFonts / editorFonts 同形状）。 */
export interface UiFontFace {
    id: string;
    name: string;
    family: string;
}

export interface UiShellServiceHost {
    readonly els: Record<string, any>;
    readonly rt: any;
    readonly uiFonts: UiFontFace[];
    readonly cjkFonts: UiFontFace[];
    readonly editorFonts: UiFontFace[];
    iconSvg(icon: string, size?: number): string;
    readonly lockIcon: string;
    readonly unlockIcon: string;
}

export class UiShellService implements Service {
    readonly id = 'ui';
    private readonly host: UiShellServiceHost;

    constructor(host: UiShellServiceHost) {
        this.host = host;
    }

    /** DOM 引用表。缺键说明 markup 与 dom-refs 不同步，调用方自行兜底。 */
    get els(): Record<string, any> {
        return this.host.els;
    }

    /** Wails 运行时；浏览器 dev 下为空对象。 */
    get rt(): any {
        return this.host.rt;
    }

    /** 三套字体表按用途分组，避免 consumers 分别拿三个键。 */
    get fonts(): {ui: UiFontFace[]; cjk: UiFontFace[]; editor: UiFontFace[]} {
        return {ui: this.host.uiFonts, cjk: this.host.cjkFonts, editor: this.host.editorFonts};
    }

    iconSvg(icon: string, size?: number): string {
        return this.host.iconSvg(icon, size);
    }

    get lockIcon(): string {
        return this.host.lockIcon;
    }

    get unlockIcon(): string {
        return this.host.unlockIcon;
    }
}
