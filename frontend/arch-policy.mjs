// frontend/arch-policy.ts：前端分层架构契约（唯一真源）。
//
// 目的：把「谁能依赖谁」从散落在 AGENTS.md 的自然语言，变成机器可校验的规则。
// 参照 deepseek-harness / ZCode / opencode 的共同做法：边界声明 + 门禁命令 + 存量渐进收编。
//
// 用法：
//   node scripts/arch-check.mjs            # 全量检查
//   node scripts/arch-check.mjs --changed  # 只检查 git 改动涉及的文件
//   npm run arch:check
//
// 规则（按优先级）：
//   R1 分层方向：模块只能 import tier ≤ 自身的分区（tier 越小越底层）。
//   R2 同层隔离：同 tier 的不同分区之间不得直接 import（跨域一律经 deps/ctx 注入或组合根接线）。
//   R3 未登记分区：src/ 下出现策略未登记的分区目录 → 红（新分区必须在这里声明职责与层级）。
//   R4 循环依赖：分区级依赖图不得有环。
// 违反 R1/R2 的存量边登记在 arch-baseline.json，只减不增；新增边必须改设计或先在基线里说明理由。
//
// ── 状态服务化判据（2026-12 定，从 doc / workspace 两组实践中总结）─────────────
// 服务化 = 把 main.js 顶层的裸 let 收进类实例，由 core/container.ts 装配。
// 判断标准不看「变量个数」，看这个状态有没有唯一的语义所有者。实测结论：
//
// ✅ 该做
//   · 身份型状态：当前文件、当前工作区根。有明确语义、多处读、写点集中且必须一致。
//     （DocService 6 字段 / 320 处引用；WorkspaceService 1 字段 / 23 处引用）
//   · 状态簇：同域多个变量共享生命周期（如群聊的 runtime/sidebar/view/memberView 5 个对象）。
//     收成一个命名空间，消掉一组平铺 let。
//   · 多写点的状态：写路径分散是 bug 温床，收进服务后写点必然经过同一个所有者。
//
// ❌ 不该做（做了只会更差，别拿"消除 let"当理由）
//   · 配置快照（settings）：高频读、整体替换、写点本就只有 1 个。包成 settingsSvc.value 会让
//     400+ 个读点全部变长，可读性净损失，而一致性风险本来就不存在。
//   · 单例对象槽位（explorer）：一个变量换成服务的一个字段，只多一层间接，零收益。
//   · 创建依赖很重的模块：把 createExplorer 那 27 行 deps 搬进服务，等于把耦合换个地方写
//     （AGENTS.md「搬走协调者只是转移耦合」）。槽位化可以，创建逻辑留原地。
//
// 接入方式：main.js 里 services.register({id, create}) + services.get(id)；
// 服务间依赖写 deps（如 deps: ['workspace']），容器保证先建依赖、销毁时反向。


/** 分区层级：0 最底层，数字越大越靠近组合根。 */
export const TIERS = {
  0: '纯基础：无业务语义，谁都可以依赖',
  1: '横向能力：单一基础设施（如插件系统），被功能域使用但不含业务语义',
  2: '功能域：单一业务能力，只依赖 tier 0 / 1',
  3: '集成域：编排多个功能域，或持有跨域桥',
  4: '组合根：装配全部，不被任何分区依赖',
};

/**
 * 分区定义。owner 用于回答「这个目录归谁负责」，role 是该分区允许出现的职责。
 * 新增分区必须在此登记，否则 R3 报红。
 */
export const AREAS = {
  core: {
    tier: 0,
    role: '纯基础：转义 / 格式化 / DOM 工厂 / 图标 / 存储 / 事件总线 / 格式化器 / 通用 UI 原语（右键菜单、图片灯箱、编辑菜单）/ 审批规格构造',
    constraint: '不得出现业务语义、不得 import 任何域分区',
  },
  types: {
    tier: 0,
    role: '跨域类型声明（.d.ts 与纯类型模块）',
    constraint: '只放类型，不放运行时代码',
  },
  plugin: {
    tier: 1,
    role: '插件基础设施：加载与生命周期、上下文隔离、命令/工具/服务/视图/设置面板注册、AI provider 桥',
    constraint: '只依赖 core；各功能域可直接使用它（它是横向能力，不是宿主的一部分）',
  },
  state: {
    tier: 1,
    role: '状态服务：有明确所有者的共享状态（文档 / 工作区 / 设置 / 通知 / UI 宿主）',
    constraint: '只依赖 core；不得依赖任何业务域。服务之间单向依赖，出现循环说明划分错了',
  },
  editor: {tier: 2, role: '编辑器域：Ace/jsoneditor 封装、视图模式、查找替换、多光标'},
  explorer: {tier: 2, role: '文件树域：树/列表渲染、展开态、文件操作入口'},
  reading: {tier: 2, role: '阅读模式域：书籍、分页、阅读主题'},
  settings: {tier: 2, role: '设置域：设置页各 pane、设置项规则、同步通道'},
  terminal: {tier: 2, role: '终端域：ConPTY 会话、dock 视图'},
  writing: {tier: 2, role: '写作域：写作模式 UI、排版、起名器'},
  db: {tier: 2, role: '数据库域：SQL 结果视图、连接状态'},
  maven: {tier: 2, role: 'Maven 域：依赖树、构建入口'},
  'git-graph': {tier: 2, role: 'Git 图谱域：提交图渲染'},
  devtools: {tier: 2, role: '调试台域：日志/网络/性能面板'},
  orchestration: {tier: 2, role: '编排域：编排批次树视图'},
  'app-pages': {tier: 2, role: '应用页面域：页面清单与导航'},
  dev: {tier: 2, role: '开发模式专用：mock 后端与开发期工具'},
  shell: {
    tier: 3,
    role: '宿主集成层：app_control 动作、菜单、文档服务、窗口形态、插件接线',
    constraint: '不含纯 UI 原语（已下沉 core）；不含插件基础设施（已独立为 plugin 分区）',
  },
  bridge: {tier: 3, role: '跨域桥：虚拟标签页创建点、AI 会话与内容区的接线'},
  ai: {tier: 3, role: 'AI 域：面板、会话、工具执行、子代理'},
  '(root)': {tier: 4, role: '组合根：main.js 与顶层装配，可依赖全部'},
};

/** 允许的同层跨区依赖（成对声明，双向都要写）。现有边一律先进基线，这里只放「设计上就该存在」的。 */
export const ALLOWED_SAME_TIER = [
  // 暂无：同层跨区一律经 deps/ctx 注入或组合根接线
];

/** 检查扫描的扩展名。 */
export const SOURCE_EXTS = ['.ts', '.js', '.tsx', '.mjs'];

/** 扫描时跳过的目录。 */
export const SKIP_DIRS = ['vendor', 'node_modules'];

/** 基线文件（存量违规，只减不增）。 */
export const BASELINE_FILE = 'arch-baseline.json';
