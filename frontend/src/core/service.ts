// core/service.ts：服务契约。
//
// 服务 = 「一组状态的唯一所有者 + 一个稳定接口」。它解决的是 main.js 顶层 51 个
// 裸 let 只能靠 deps 一层层转发的问题：状态有了主人，消费者依赖接口而不是实现细节。
//
// 判据（与 arch-policy.mjs 的「状态服务化判据」同一份，改一处要同步另一处）：
//   ✅ 该做：身份型状态（当前文件 / 当前工作区根）、状态簇（同域多变量共享生命周期）、
//           多写点状态（写路径分散是 bug 温床）
//   ❌ 不该做：配置快照（settings，高频读、整体替换、单写点，包一层只让 400+ 读点变长）、
//           单例对象槽位（explorer，一个变量换成服务的一个字段，只多一层间接）、
//           创建依赖很重的模块（搬 deps = 转移耦合）
//
// 与 core/container.ts 的关系：Container 负责「按依赖顺序创建 + 反向销毁」，
// 本文件只定义服务长什么样、以及服务集合的类型形态。

/** 所有服务的基类契约。 */
export interface Service {
    /** 服务 id，与容器注册名一致（小写短横线：doc / workspace / settings）。 */
    readonly id: string;
    /** 释放钩子；容器按创建的反向顺序调用。 */
    dispose?(): void;
}

/**
 * 服务集合的形态：id → 实例。
 * 具体有哪些服务由 `shell/services.ts` 的 `Services` 类型声明（那边是组合根侧）。
 */
export type ServiceRegistry = Record<string, Service>;

/**
 * 从服务集合里按 id 取实例，类型安全。
 * 仅供 Feature / 组合根使用；服务之间不互相 get，依赖一律写成显式字段。
 */
export function pickService<T extends ServiceRegistry, K extends keyof T>(services: T, id: K): T[K] {
    const svc = services[id];
    if (!svc) throw new Error('服务未装配：' + String(id));
    return svc;
}
