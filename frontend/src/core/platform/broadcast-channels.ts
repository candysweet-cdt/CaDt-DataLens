// 同源 WebView 间的瞬态 BroadcastChannel 名。这里没有持久化键和 Wails EventsOn。
const APP_CHANNEL_NAMESPACE = 'cadt';
const MONITOR_CHANNEL_PROTOCOL = 'monitor-v1';

export type MonitorChannelKind = 'session' | 'group';

// 应用名空间、协议版本、目标类型各自独立；转义 ID，避免跨组冒认。
// 保持已发布的 v1 通道名不变，让原窗、独立窗与原生探针共用同一协议契约。
export function monitorChannelName(kind: MonitorChannelKind, id: string): string {
    return [APP_CHANNEL_NAMESPACE + '-' + MONITOR_CHANNEL_PROTOCOL, kind, encodeURIComponent(id)].join(':');
}
