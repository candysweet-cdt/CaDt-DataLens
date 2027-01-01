// 静态窗口模板只写图标键。Vite 拼好各入口的共享 HTML 后调用，与运行时共用注册表。
// 严格限制占位符格式，避免拼错键或丢失 class 后静默留下空按钮。
import {ICONS, iconSvg} from '../src/core/icons.ts';

// 模板沿用查找栏、关闭按钮等紧凑位置的 10px，其余档位与运行时护栏一致。
const placeholder = /<cadt-icon name="([a-z0-9-]+)"(?: size="(10|12|14|16|20|32)")?(?: class="([\w-]+(?: [\w-]+)*)")?><\/cadt-icon>/g;

export function expandStaticIcons(html: string): string {
    const result = html.replace(placeholder, (_, name: string, size?: string, classes?: string) => {
        if (!Object.hasOwn(ICONS, name)) throw new Error(`未注册的静态图标：${name}`);
        const svg = iconSvg(name, size ? Number(size) : undefined);
        return classes ? svg.replace('<svg ', `<svg class="${classes}" `) : svg;
    });
    const invalid = result.match(/<\/?cadt-icon\b[^>]*>/i);
    if (invalid) throw new Error(`静态图标格式错误：${invalid[0]}`);
    return result;
}
