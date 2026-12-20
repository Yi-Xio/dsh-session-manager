import { Context } from "@deepseek-ai/cordis";
/**
 * Services the Host half uses. The session move/delete core reads
 * `ctx.sessions`, `ctx.agents` and `ctx.workspaceRegistry` directly, and the
 * session runtime resolves the persistence services; Cordis refuses undeclared direct
 * property access, so they are listed here before activation.
 */
declare const inject: string[];
/**
 * Register the plugin routes. Returns the disposers so Cordis can unwind them.
 */
declare function apply(ctx: Context): (() => void) | undefined;
export { apply, inject };
//# sourceMappingURL=index.d.ts.map