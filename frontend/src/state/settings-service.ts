// state/settings-service.ts：设置状态的唯一所有者。
//
// 为什么会存在：main.js 把 60 个设置相关能力逐个经 getter 转给各域（settings-ui 的
// deps 里就有 125 处 deps.settings 的直接读写）。状态没有主人，消费者看到的是
// 「60 个平权字段」，分不清哪些属于设置域、哪些是别域的动作。
//
// 本服务承担设置域自己的那部分：值、键名、应用/落盘、主题表、开发模式开关。
// 跨域动作（写作模式重绘、终端主题同步等）不属于这里，归各域。
//
// 判据提醒（见 core/service.ts 与 arch-policy.mjs）：settings 是**配置快照**，
// 高频读、整体替换、写点集中，因此本服务只做「归位 + 接口」，不搬行为。
import type {Service} from '../core/service.ts';

/** 宿主提供的能力；main.js 用 getter 实现，避免拍 let 快照。 */
export interface SettingsServiceHost {
    readonly value: Record<string, any>;
    readonly key: string;
    /** 全量重绘 + 落盘 + 广播（settings-ui 的 applySettings）。 */
    apply(): void;
    defaultFormatSettings(): Record<string, any>;
    listThemes(): any[];
    readonly developerMode: boolean;
    refreshDeveloperMode(): void;
    refreshLogPath(): void;
    applySidebarUI(): void;
}

export class SettingsService implements Service {
    readonly id = 'settings';
    private readonly host: SettingsServiceHost;

    constructor(host: SettingsServiceHost) {
        this.host = host;
    }

    /** 设置对象本体。整体替换请经宿主，不要原地 mutate 结构。 */
    get value(): Record<string, any> {
        return this.host.value;
    }

    get key(): string {
        return this.host.key;
    }

    apply(): void {
        this.host.apply();
    }

    defaultFormatSettings(): Record<string, any> {
        return this.host.defaultFormatSettings();
    }

    listThemes(): any[] {
        return this.host.listThemes();
    }

    get developerMode(): boolean {
        return this.host.developerMode;
    }

    refreshDeveloperMode(): void {
        this.host.refreshDeveloperMode();
    }

    refreshLogPath(): void {
        this.host.refreshLogPath();
    }

    applySidebarUI(): void {
        this.host.applySidebarUI();
    }
}
