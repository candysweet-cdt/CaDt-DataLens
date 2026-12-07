// core/ui/container.ts：服务容器 —— 注册、依赖解析、懒实例化、反向销毁。
//
// 为什么需要：main.js 顶层散着 51 个可变状态，每个消费者都要自己包一层 getter
// （`file: () => file`）。参照 deepseek-harness 的「Give shared state an owner」，
// 状态应挂在服务实例上，由容器按依赖顺序装配。
//
// 与 Cordis 的取舍：那个 2865 行里有约 73% 是插件动态生态专属（装饰器、拦截配置、
// 隔离域、热重载、可调用服务、配置 schema）。我们是单 exe 静态打包、服务数量有限，
// 只实现真正用得上的部分。扩展点在文件末尾集中说明，位置预留但**不放空壳 API**——
// 调用未实现的接口应当明确报错，而不是静默返回假结果。

/**
 * 服务 id → 实例类型的映射。由**组合根**（src/main.ts）提供，容器本身不认识任何具体服务。
 *
 * 为什么不在这里 import DocService / WorkspaceService：arch-policy 的 R1/R4 禁止
 * core → state 的边（即使 `import type` 也会被算成边，见 scripts/arch-check.mjs 的
 * 边收集正则），而 state 服务本来就依赖 core，依赖成环。把映射留在组合根既满足分层，
 * 又让 `get('doc')` 拿到真实类型。
 */
export interface ServiceContext<M = Record<string, any>> {
    /** 取服务（按依赖顺序创建）。映射 M 里登记的 id 返回真实类型。 */
    get<K extends keyof M>(id: K): M[K];
    get<T = any>(id: string): T;
    /** 该服务是否已注册（不代表已实例化）。 */
    has(id: string): boolean;
    /** 容器自身（供需要注册/诊断能力的服务反向访问）。 */
    readonly container: Container<M>;
}

/** 一个服务的定义。 */
export interface ServiceDef<T = any> {
    /** 唯一 id；约定用小写短横线（doc / workspace / ai-session）。 */
    id: string;
    /** 依赖的服务 id；创建本服务前先创建它们。 */
    deps?: readonly string[];
    /** 创建实例。可在此经 ctx.get 取依赖（也可直接读 applyDeps 注入的形参）。 */
    create: (ctx: ServiceContext<any>) => T;
    /** 销毁钩子；按依赖的反向顺序调用。 */
    dispose?: (instance: T) => void;
    /** false = 注册时立即创建；默认 true（首次 get 才创建）。 */
    lazy?: boolean;
    /** 预留：将来按 tag 批量查询与销毁（如 route/infra/domain）。当前不参与任何逻辑。 */
    tags?: readonly string[];
}

/** 生命周期事件。容器自身不写日志，由订阅方决定怎么记。 */
export type LifecycleEvent =
    | {type: 'registered'; id: string}
    | {type: 'creating'; id: string}
    | {type: 'created'; id: string; instance: unknown}
    | {type: 'disposing'; id: string}
    | {type: 'disposed'; id: string}
    | {type: 'error'; id: string; phase: 'create' | 'dispose'; error: Error};

export type LifecycleListener = (e: LifecycleEvent) => void;

/** 依赖注入容器。同步实现——异步服务请自行在 create 内管好 Promise 并暴露就绪信号。 */
export class Container<M = Record<string, any>> implements ServiceContext<M> {
    private readonly defs = new Map<string, ServiceDef>();
    private readonly instances = new Map<string, unknown>();
    /** 正在创建中的服务（用于循环依赖检测）。 */
    private readonly creating = new Set<string>();
    /** 实例化顺序；销毁时反向遍历。 */
    private readonly order: string[] = [];
    private readonly listeners = new Set<LifecycleListener>();
    private disposed = false;

    /**
     * 预留：子作用域父指针。当前恒为 null（只有根容器）。
     * 将来做作用域隔离时，子容器在此指向父容器，未命中时向上查找。
     */
    readonly parent: Container<M> | null = null;

    get container(): Container<M> {
        return this;
    }

    /** 注册服务。重复 id 直接报错（静默覆盖会让装配顺序问题变成难查的幽灵）。 */
    register<T>(def: ServiceDef<T>): this {
        if (this.disposed) throw new Error('容器已销毁，不能再注册服务：' + def.id);
        if (!def || typeof def.id !== 'string' || !def.id) throw new Error('服务定义缺少 id');
        if (typeof def.create !== 'function') throw new Error('服务 ' + def.id + ' 缺少 create');
        if (this.defs.has(def.id)) throw new Error('服务重复注册：' + def.id);
        this.defs.set(def.id, def as ServiceDef);
        this.emit({type: 'registered', id: def.id});
        if (def.lazy === false) this.get(def.id);
        return this;
    }

    /** 批量注册（任一失败即抛出，已注册的保留——调用方应在装配阶段一次性完成）。 */
    registerAll(defs: readonly ServiceDef[]): this {
        for (const def of defs) this.register(def);
        return this;
    }

    has(id: string): boolean {
        return this.defs.has(id);
    }

    /** 是否已实例化。 */
    created(id: string): boolean {
        return this.instances.has(id);
    }

    /** 取服务（按需创建）。映射 M 里登记的 id 返回真实类型，其余回落到 T。 */
    get<K extends keyof M>(id: K): M[K];
    get<T = any>(id: string): T;
    get(id: string): any {
        if (this.disposed) throw new Error('容器已销毁，不能再取服务：' + id);
        return this.resolve(id, []);
    }

    /** 订阅生命周期事件，返回取消订阅函数。 */
    onLifecycle(fn: LifecycleListener): () => void {
        this.listeners.add(fn);
        return () => { this.listeners.delete(fn); };
    }

    /** 已注册的服务 id（按注册顺序）。 */
    ids(): string[] {
        return [...this.defs.keys()];
    }

    /** 已实例化的 id（按实例化顺序，即销毁的反向顺序）。 */
    createdIds(): string[] {
        return [...this.order];
    }

    /** 依赖图快照，供诊断与架构检查使用。 */
    graph(): Array<{id: string; deps: string[]; created: boolean}> {
        return [...this.defs.values()].map((d) => ({
            id: d.id,
            deps: [...(d.deps || [])],
            created: this.instances.has(d.id),
        }));
    }

    /** 按依赖的反向顺序销毁全部实例。可重复调用（幂等）。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        for (let i = this.order.length - 1; i >= 0; i--) {
            const id = this.order[i];
            const def = this.defs.get(id);
            const instance = this.instances.get(id);
            this.emit({type: 'disposing', id});
            try {
                def?.dispose?.(instance);
            } catch (e) {
                // 销毁失败不阻断其余服务释放：这是尽力而为路径，经事件上报而不是吞掉。
                this.emit({type: 'error', id, phase: 'dispose', error: asError(e)});
            }
            this.instances.delete(id);
            this.emit({type: 'disposed', id});
        }
        this.order.length = 0;
        this.creating.clear();
        this.listeners.clear();
    }

    // ── 内部 ──────────────────────────────────────────────

    private resolve(id: string, path: string[]): unknown {
        if (this.instances.has(id)) return this.instances.get(id);
        const def = this.defs.get(id);
        if (!def) {
            const by = path.length ? '（被 ' + path[path.length - 1] + ' 依赖）' : '';
            throw new Error('服务未注册：' + id + by);
        }
        if (this.creating.has(id)) {
            const from = path.indexOf(id);
            const chain = (from >= 0 ? path.slice(from) : path).concat(id);
            throw new Error('循环依赖：' + chain.join(' → '));
        }
        this.creating.add(id);
        this.emit({type: 'creating', id});
        try {
            for (const dep of def.deps || []) this.resolve(dep, path.concat(id));
            let instance: unknown;
            try {
                instance = def.create(this);
            } catch (e) {
                this.emit({type: 'error', id, phase: 'create', error: asError(e)});
                throw new Error('服务创建失败：' + id + ' —— ' + asError(e).message);
            }
            this.instances.set(id, instance);
            this.order.push(id);
            this.emit({type: 'created', id, instance});
            return instance;
        } finally {
            this.creating.delete(id);
        }
    }

    private emit(e: LifecycleEvent): void {
        for (const fn of this.listeners) {
            try {
                fn(e);
            } catch {
                // 订阅方自身出错不能影响容器装配流程；丢弃该订阅方的异常。
            }
        }
    }
}

function asError(e: unknown): Error {
    return e instanceof Error ? e : new Error(String(e));
}

// ── 扩展点（当前未实现，位置与形状在此说明）────────────────
//
// 1. 作用域隔离（Cordis 的 ctx.isolate）
//    用途：同一服务 id 在不同作用域拿到不同实例（如每个 AI 会话一份 stream 缓冲）。
//    落点：Container.parent + ServiceDef.scope；resolve 未命中时向 parent 查找。
//    暂不实现：当前所有服务都是窗口级单例，没有真实的多作用域需求。
//
// 2. 拦截配置（Cordis 的 ctx.intercept）
//    用途：同一服务对不同消费者给不同配置。
//    落点：ServiceContext.get(id, intercept?) 的第二参数 + 实例缓存变多份。
//    暂不实现：我们的服务配置来自 settings 单例，不需要按消费者分叉。
//
// 3. 热重载（Cordis 的 fiber 卸载 + 重建）
//    用途：改代码后不重启即可重挂服务。
//    落点：dispose 已按反向序实现，重建 = 重新 register 同一批 def + get。
//    暂不实现：单 exe 打包，改代码本来就要重新构建。
//
// 4. 异步服务（create 返回 Promise）
//    用途：服务初始化需要读磁盘/连数据库。
//    落点：getAsync(id) 与 resolve 的异步分支；调用方全部要 await。
//    暂不实现：会让所有消费点变成异步；当前服务都是同步构造。
