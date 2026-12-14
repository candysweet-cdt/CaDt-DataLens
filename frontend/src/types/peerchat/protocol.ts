// 单机 Wails 协议。窗口只投影服务端事实，选人、预算和执行权不在浏览器。
export const peerExample = '3 月下单、4 月到账的订单，该算在哪个月？';
export interface Member { id: string; name: string }
export interface Room { id: string; title: string; members: Member[] }
export type Audience = 'auto' | 'selected' | 'all' | 'share';
export interface Send {
    room: string; clientId: string; text: string; mode: Audience; mentions: string[]; replyTo: string;
}
export interface Message {
    id: string; seq: number; memberId: string; text: string; replyTo: string;
    mode: Audience | 'answer'; targets: string[]; reason: string;
    status: 'done' | 'streaming' | 'queued' | 'failed' | 'cancelled' | 'interrupted';
    input: number; output: number; held: number;
}
export interface Snapshot {
    room: Room; revision: number; messages: Message[];
    usage: { calls: number; input: number; output: number; held: number; limit: number };
}
export interface API {
    PeerRooms(): Promise<Room[]>;
    PeerRoomCreate(title: string, names: string[]): Promise<Room>;
    PeerSend(s: Send): Promise<{id: string; targets: string[]}>;
    PeerStop(room: string, id: string): Promise<void>;
    PeerSnapshot(room: string, after: number): Promise<Snapshot>;
}

