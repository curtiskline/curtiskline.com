import { createApp } from './app';
import type { AdminEnv } from './env';

const app = createApp();

export default { fetch: (request, env, ctx) => app.fetch(request, env, ctx) } satisfies ExportedHandler<AdminEnv>;
