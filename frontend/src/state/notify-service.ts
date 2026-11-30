// state/notify-service.ts：用户可见反馈的唯一出口（状态栏 flash / 对话框 / 消息中心）。
//
// 为什么单独成服务：flash 在每个域的 deps 里都是一个裸函数键（settings-ui 用了 12 次），
// 各自包一层箭头。收成服务后消费者依赖 `notify.flash(...)`，宿主换实现（例如改成
// 消息中心投递）不用改 20 个调用点。
import type {Service} from '../core/service.ts';

export interface NotifyServiceHost {
    /** 状态栏短提示。isError 决定样式与停留时长。 */
    flash(message: string, isError?: boolean): void;
}

export class NotifyService implements Service {
    readonly id = 'notify';
    private readonly host: NotifyServiceHost;

    constructor(host: NotifyServiceHost) {
        this.host = host;
    }

    flash(message: string, isError = false): void {
        this.host.flash(message, isError);
    }
}
