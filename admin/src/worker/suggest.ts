/**
 * Claude vision suggestions for alt text / title / tags. Nothing is saved here.
 *
 * Plain `fetch` against the Messages API (no SDK). Structured output (`output_config.format` json_schema) is used instead of a forced
 * tool call because Claude Sonnet 5.5 rejects forced `tool_choice`. The `tags` items are an `enum` of the current vocabulary (plus the
 * photo's own year when its date is known), and the result is re-filtered server-side anyway: never trust model output.
 */
import { MAX_ALT, MAX_TITLE, type Photo, type SuggestResponse } from '../shared/api';
import { AppError } from './http';
import { cfImageUrl } from './naming';

const API_URL = 'https://api.anthropic.com/v1/messages';
const API_VERSION = '2023-06-01';
const TIMEOUT_MS = 45_000;
const ALT_MAX_CHARS = 200;

export interface SuggestInput {
  photo: Photo;
  sectionTitle: string;
  vocabulary: string[];
  imgHost: string;
  apiKey: string | undefined;
  model: string;
  fetchFn: typeof fetch;
}

const SYSTEM_PROMPT = `You write accessibility text and tags for a personal photography portfolio.

alt: ONE concrete, descriptive sentence of what is visible, written for someone who cannot see the image. Maximum ${ALT_MAX_CHARS} characters. Do not start with "Photo of", "Image of", "Picture of" or similar. No hashtags, no quotation marks, no speculation about names or locations you cannot see.
title: a short, plain title (2 to 6 words, no trailing period).
tags: choose only from the allowed list given by the schema; pick the few that clearly apply (usually 2 to 6). Never invent tags.`;

export function buildSchema(allowedTags: string[]): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    alt: { type: 'string', description: `One descriptive sentence, at most ${ALT_MAX_CHARS} characters, not starting with "photo of".` },
    title: { type: 'string', description: 'Short plain title, 2 to 6 words.' },
  };
  const required = ['alt', 'title'];
  if (allowedTags.length > 0) {
    properties.tags = { type: 'array', items: { type: 'string', enum: allowedTags } };
    required.push('tags');
  }
  return { type: 'object', properties, required, additionalProperties: false };
}

function allowedTagsFor(photo: Photo, vocabulary: string[]): string[] {
  const allowed = new Set(vocabulary);
  // A year is offered only when the photo's capture date makes it certain.
  if (photo.date && !Number.isNaN(Date.parse(photo.date))) allowed.add(String(new Date(photo.date).getUTCFullYear()));
  return [...allowed].sort();
}

function trimAlt(s: string): string {
  let alt = s.trim().replace(/^["'`]+|["'`]+$/g, '').replace(/^(a |an )?(photo|photograph|image|picture) of (an? |the )?/i, '');
  alt = alt.charAt(0).toUpperCase() + alt.slice(1);
  if (alt.length > ALT_MAX_CHARS) {
    const cut = alt.slice(0, ALT_MAX_CHARS - 1);
    const lastSpace = cut.lastIndexOf(' ');
    alt = (lastSpace > 100 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:-]+$/, '') + '…';
  }
  return alt.slice(0, MAX_ALT);
}

export async function suggestForPhoto(input: SuggestInput): Promise<SuggestResponse> {
  const { photo } = input;
  if (!input.apiKey) throw new AppError(503, 'not_configured', 'ANTHROPIC_API_KEY is not set on this Worker');
  const allowed = allowedTagsFor(photo, input.vocabulary);

  const context = [
    `Section: ${input.sectionTitle}`,
    photo.date ? `Date taken: ${photo.date.slice(0, 10)}` : 'Date taken: unknown',
    photo.tags.length ? `Existing tags: ${photo.tags.join(', ')}` : 'Existing tags: none',
    photo.title ? `Existing title: ${photo.title}` : null,
    photo.caption ? `Existing caption: ${photo.caption}` : null,
  ]
    .filter(Boolean)
    .join('\n');

  const body = {
    model: input.model,
    max_tokens: 4096,
    system: SYSTEM_PROMPT,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: buildSchema(allowed) } },
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'url', url: cfImageUrl(input.imgHost, photo.key, 1200) } },
          { type: 'text', text: `Context for this photo:\n${context}\n\nReturn the alt text, a title and tags.` },
        ],
      },
    ],
  };

  let res: Response;
  try {
    res = await input.fetchFn(API_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': input.apiKey, 'anthropic-version': API_VERSION },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    throw new AppError(502, 'upstream_error', timedOut ? 'The AI request timed out' : 'Could not reach the AI service');
  }
  if (!res.ok) {
    await res.body?.cancel();
    // The upstream body is deliberately not forwarded: it can echo request details.
    throw new AppError(502, 'upstream_error', `The AI service returned an error (HTTP ${res.status})`);
  }

  const data = (await res.json().catch(() => null)) as { stop_reason?: string; content?: { type: string; text?: string }[] } | null;
  if (!data || data.stop_reason === 'refusal' || data.stop_reason === 'max_tokens') {
    throw new AppError(502, 'upstream_error', data?.stop_reason === 'refusal' ? 'The AI service declined this image' : 'The AI response was cut off or unreadable');
  }
  const text = data.content?.find((b) => b.type === 'text')?.text;
  let parsed: { alt?: unknown; title?: unknown; tags?: unknown };
  try {
    parsed = JSON.parse(text ?? '');
  } catch {
    throw new AppError(502, 'upstream_error', 'The AI response was not valid JSON');
  }
  if (typeof parsed.alt !== 'string' || typeof parsed.title !== 'string') throw new AppError(502, 'upstream_error', 'The AI response was incomplete');

  const allow = new Set(allowed);
  const tags = Array.isArray(parsed.tags) ? [...new Set(parsed.tags.filter((t): t is string => typeof t === 'string' && allow.has(t)))].sort() : [];
  return {
    alt: trimAlt(parsed.alt),
    title: parsed.title.trim().replace(/\.$/, '').slice(0, MAX_TITLE),
    tags,
  };
}
