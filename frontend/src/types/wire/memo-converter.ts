// 便签插件转换的最小端口。视图不加载插件注册表；文件选择 / 写入仍由可信宿主管理。
export type MemoConverterInput = {
    scope: 'global' | 'workspace';
    workspace: string;
    title: string;
    suggestedName: string;
    html: string;
    images: Array<{name: string; mime: string; base64: string}>;
};
export type MemoConverter = {label: string; run: (input: MemoConverterInput) => Promise<void>};
export type MemoConverterPort = {list: () => MemoConverter[]; unavailable?: () => string};
