import { beforeEach, describe, expect, it } from 'vitest';
import { SuggestResponseSchema } from '../src/shared/api';
import { buildSchema } from '../src/worker/suggest';
import { getMeta, makeHarness, q, resetData, seed, type Harness } from './helpers';

const API = 'https://api.anthropic.com/v1/messages';
let reply: () => Response | Promise<Response>;
let h: Harness;

const anthropicReply = (obj: unknown, extra: Record<string, unknown> = {}) =>
  Response.json({ id: 'msg_1', type: 'message', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(obj) }], ...extra });

beforeEach(async () => {
  await resetData();
  await seed([{ id: 'p1', title: 'Old', tags: ['desert'], date: '2025-05-18T02:14:56Z', caption: 'cap' }, { id: 'nodate', alt: '' }]);
  reply = () => anthropicReply({ alt: 'A tall wooden temple glowing at dawn over the playa.', title: 'Temple at dawn.', tags: ['desert', 'night'] });
  h = await makeHarness({ env: { ANTHROPIC_API_KEY: 'sk-ant-test-key' }, fetchRoutes: { [API]: () => reply() } });
});

describe('POST /photos/:id/suggest', () => {
  it('returns alt/title/tags and saves nothing', async () => {
    const before = await q('SELECT * FROM photos WHERE id = ?1', 'p1');
    const r = await h.json('POST', '/api/photos/p1/suggest');
    expect(r.status).toBe(200);
    expect(SuggestResponseSchema.parse(r.body)).toEqual({ alt: 'A tall wooden temple glowing at dawn over the playa.', title: 'Temple at dawn', tags: ['desert', 'night'] });
    expect(await q('SELECT * FROM photos WHERE id = ?1', 'p1')).toEqual(before);
    expect(await getMeta('change_seq')).toBeNull();
  });

  it('calls the Messages API with the key, model, the 1200px transform URL, context and a vocabulary-constrained schema', async () => {
    await h.json('POST', '/api/photos/p1/suggest');
    const call = h.fetchCalls.find((c) => c.url === API)!;
    const headers = call.init!.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('sk-ant-test-key');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    const body = JSON.parse(call.init!.body as string);
    expect(body.model).toBe('claude-test-model');
    expect(body.tool_choice).toBeUndefined(); // forced tool use is rejected by current models
    const content = body.messages[0].content;
    expect(content[0]).toEqual({
      type: 'image',
      source: { type: 'url', url: 'https://img.example.test/cdn-cgi/image/width=1200,quality=82,fit=scale-down,format=auto,onerror=redirect/photos/burning-man/2025/p1.jpg' },
    });
    expect(content[1].text).toContain('Section: Burning Man');
    expect(content[1].text).toContain('Date taken: 2025-05-18');
    expect(content[1].text).toContain('Existing tags: desert');
    expect(body.system).toMatch(/200 characters/);
    expect(body.system).toMatch(/Photo of/);
    const schema = body.output_config.format.schema;
    expect(body.output_config.format.type).toBe('json_schema');
    expect(schema.properties.tags.items.enum).toEqual(['2025', 'art', 'desert', 'interfuse', 'nevada', 'night']); // vocabulary + the photo's year
    expect(schema.additionalProperties).toBe(false);
  });

  it('only offers a year when the photo has a date', async () => {
    await h.json('POST', '/api/photos/nodate/suggest');
    const body = JSON.parse(h.fetchCalls.find((c) => c.url === API)!.init!.body as string);
    expect(body.output_config.format.schema.properties.tags.items.enum).toEqual(['art', 'desert', 'interfuse', 'nevada', 'night']);
  });

  it('drops tags outside the allowed set and a wrong year, dedupes, and trims over-long alt text', async () => {
    reply = () => anthropicReply({ alt: 'Photo of ' + 'a long description of dusty things '.repeat(12), title: ' Big Title ', tags: ['desert', 'invented', '1999', 'desert', '2025', 42] });
    const r = await h.json('POST', '/api/photos/p1/suggest');
    expect(r.body.tags).toEqual(['2025', 'desert']);
    expect(r.body.alt.length).toBeLessThanOrEqual(200);
    expect(r.body.alt.startsWith('Long description')).toBe(true);
    expect(r.body.title).toBe('Big Title');
  });

  it('answers a clean 502 for upstream HTTP errors (without echoing the body), refusals, truncation, bad JSON and network failure', async () => {
    reply = () => new Response('{"error":{"message":"secret upstream detail sk-ant-test-key"}}', { status: 529 });
    let r = await h.json('POST', '/api/photos/p1/suggest');
    expect(r.status).toBe(502);
    expect(r.body.error.code).toBe('upstream_error');
    expect(JSON.stringify(r.body)).not.toContain('secret upstream detail');
    expect(JSON.stringify(r.body)).not.toContain('sk-ant');
    reply = () => anthropicReply({}, { stop_reason: 'refusal' });
    expect((await h.json('POST', '/api/photos/p1/suggest')).status).toBe(502);
    reply = () => anthropicReply({ alt: 'x' }, { stop_reason: 'max_tokens' });
    expect((await h.json('POST', '/api/photos/p1/suggest')).status).toBe(502);
    reply = () => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }] });
    expect((await h.json('POST', '/api/photos/p1/suggest')).status).toBe(502);
    reply = () => anthropicReply({ title: 'no alt' });
    expect((await h.json('POST', '/api/photos/p1/suggest')).status).toBe(502);
    reply = () => {
      throw new TypeError('network down');
    };
    r = await h.json('POST', '/api/photos/p1/suggest');
    expect(r.status).toBe(502);
  });

  it('maps a timeout to a 502', async () => {
    reply = () => {
      throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    };
    const r = await h.json('POST', '/api/photos/p1/suggest');
    expect(r.status).toBe(502);
    expect(r.body.error.message).toMatch(/timed out/);
  });

  it('503 when the API key is not configured, 404 for an unknown photo, and no outbound call in either case', async () => {
    const noKey = await makeHarness({ fetchRoutes: { [API]: () => reply() } });
    expect((await noKey.json('POST', '/api/photos/p1/suggest')).status).toBe(503);
    expect(noKey.fetchCalls).toHaveLength(0);
    expect((await h.json('POST', '/api/photos/ghost/suggest')).status).toBe(404);
  });
});

describe('buildSchema', () => {
  it('omits tags entirely when nothing is allowed (an empty enum is invalid)', () => {
    const s = buildSchema([]) as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(s.properties)).toEqual(['alt', 'title']);
    expect(s.required).toEqual(['alt', 'title']);
  });
});
