// Lets Node load the Worker, which imports a module that only exists in Cloudflare's runtime.
import { registerHooks } from 'node:module';

const source = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }';

registerHooks({
  resolve: (specifier, context, next) => (specifier === 'cloudflare:workers'
    ? { url: `data:text/javascript,${encodeURIComponent(source)}`, format: 'module', shortCircuit: true }
    : next(specifier, context)),
});
