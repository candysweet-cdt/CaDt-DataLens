// @ts-check
// diagram-export.ts：两处图表预览共用的本地另存为。沿用图片导出的系统文件对话框和光栅化预算。
// 操作只由工具栏触发，目标由用户选择。取消对话框时不写文件。
import {blobToDataURL} from '../image-clipboard.ts';
import {svgStandalone} from './widget.ts';
import {svgImageBlob} from './widget-image.ts';
import type {DiagramExport} from './diagram-view.ts';

type SavePort = Pick<import('../../types/backend').Backend, 'SaveFileDialog' | 'SaveDataURL'>;
type Flash = (message: string, error?: boolean) => void;

export async function saveDiagramExport(backend: SavePort, request: DiagramExport, flash: Flash, valid?: () => boolean) {
    try {
        const {svg, format, transparent, node} = request;
        const color = getComputedStyle(node).getPropertyValue('--panel2').trim();
        const background = /^#[\da-f]{3,8}$/i.test(color) ? color : getComputedStyle(document.body).backgroundColor;
        const withBackground = transparent ? svg : svg.replace(/<svg\b([^>]*)>/i, (tag: string, attrs: string) => {
            const box = attrs.match(/viewBox=["']([^"']+)["']/i)?.[1].trim().split(/[\s,]+/).map(Number);
            const x = box?.[0] || 0, y = box?.[1] || 0;
            const w = box?.[2] || '100%', h = box?.[3] || '100%';
            return tag + `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${background}"/>`;
        });
        const image = format === 'png' ? await svgImageBlob(withBackground)
            : new Blob([svgStandalone(withBackground)], {type: 'image/svg+xml'});
        if (!image) throw new Error('无法生成图像');
        const dest = await backend.SaveFileDialog('diagram.' + format);
        if (!dest) return;
        const data = await blobToDataURL(image);
        if (valid && !valid()) throw new Error('当前卡片已切换');
        await backend.SaveDataURL(dest, data);
        flash('已导出图表 · ' + dest);
    } catch (error) {
        flash('导出图表失败 · ' + String((error as Error)?.message || error), true);
    }
}
