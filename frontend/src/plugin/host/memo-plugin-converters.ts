// 主窗已加载的文档转换器：复用注册和宿主保存能力，不在便签独立窗再执行插件脚本。
import {PLUGIN_CTX_ORIGINS, pluginCtxBase, withCtx} from '../context/plugin-ctx.ts';
import {getPluginDocConverters} from '../plugins.ts';
import type {MemoConverterPort} from '../../types/wire/memo-converter.ts';
import type {Backend} from '../../types/backend.d.ts';

type MemoPluginConverterPorts = {
    backend: Backend;
    flash: (message: string, isError?: boolean) => void;
};

export function createMemoPluginConverters(deps: MemoPluginConverterPorts): MemoConverterPort {
    return {
        list: () => getPluginDocConverters().map(converter => ({
            label: converter.label,
            async run(input) {
                const ctx = withCtx(pluginCtxBase({
                    pluginId: converter.pluginId, pluginName: converter.pluginName,
                    workspace: input.workspace, sessionId: '', origin: PLUGIN_CTX_ORIGINS.export,
                }), {
                    source: 'memo', title: input.title, suggestedName: input.suggestedName, html: input.html,
                    images: input.images,
                    chooseSavePath: async (defaultName: unknown) => {
                        const path = await deps.backend.SaveFileDialog(String(defaultName || ''));
                        return path || '';
                    },
                    writeTextFile: async (path: string, content: unknown) => {
                        await deps.backend.SaveFileChecked(path, String(content ?? ''), '\n', false, 'utf-8', '');
                    },
                    writeBinaryFile: async (path: string, base64: unknown, mime: string) => {
                        await deps.backend.SaveDataURL(path, 'data:' + (mime || 'application/octet-stream') + ';base64,' + String(base64 || ''));
                    },
                    flash: (message: unknown, isError: unknown) => deps.flash(String(message ?? ''), !!isError),
                });
                await converter.convert(ctx);
            },
        })),
    };
}
