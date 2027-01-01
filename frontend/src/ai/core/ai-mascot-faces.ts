// ai-mascot-faces.ts：状态栏品牌头像共用一张矢量图。
// 只选资源中已有的表情，问候与未知状态均沿用笑脸。
const faces = new Set(['smile', 'think', 'work', 'curious', 'happy', 'oops', 'rest', 'sleepy']);

export function mascotFace(mood: string, hour: number): string {
    if (mood === 'slow' || mood === 'still') mood = hour >= 23 || hour < 5 ? 'sleepy' : 'rest';
    return '/brand/mascot-faces.svg#' + (faces.has(mood) ? mood : 'smile');
}
