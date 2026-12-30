// Gemini proxy: GEMINI_API_KEY stays on the server and never reaches the browser.
const MODEL = 'gemini-3.1-flash-image-preview';
const ASPECT_RATIOS = new Set(['1:1', '9:16', '16:9', '3:4', '4:3']);
const RESOLUTIONS = new Set(['1K', '2K']);
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_SUBJECTS = 6;
const MAX_IMAGE_CHARS = 4_000_000;
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 6;
// Every image costs money, so the whole site shares one daily budget.
const DAILY_LIMIT = Number(process.env.DAILY_IMAGE_LIMIT) || 30;

const recent = new Map<string, number[]>();
let budget = { day: '', used: 0 };

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const hits = (recent.get(ip) ?? []).filter((time) => now - time < WINDOW_MS);
  if (recent.size > 5_000) recent.clear();
  recent.set(ip, [...hits, now]);
  return hits.length >= MAX_PER_WINDOW;
}

function takeFromBudget(): boolean {
  const day = new Date().toISOString().slice(0, 10);
  if (budget.day !== day) budget = { day, used: 0 };
  if (budget.used >= DAILY_LIMIT) return false;
  budget.used += 1;
  return true;
}

// Cloudflare replaces 502 and 504 answers with its own page, so failures use 503.
const fail = (status: number, message: string) =>
  Response.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });

const text = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

export async function POST(request: Request): Promise<Response> {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return fail(403, 'Forbidden');

  const key = process.env.GEMINI_API_KEY;
  if (!key) return fail(503, 'Gemini is not configured');

  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  if (isRateLimited(ip)) return fail(429, 'Too many requests, try again in a minute');

  const body = await request.json().catch(() => null);
  const images = body?.images;
  const destination = text(body?.destination, 300);
  const validImages =
    Array.isArray(images) &&
    images.length > 0 &&
    images.length <= MAX_SUBJECTS &&
    images.every((image) => IMAGE_TYPES.has(image?.mimeType) && typeof image?.data === 'string') &&
    images.reduce((size: number, image) => size + image.data.length, 0) <= MAX_IMAGE_CHARS;
  if (!validImages || !destination || !ASPECT_RATIOS.has(body.aspectRatio) || !RESOLUTIONS.has(body.resolution)) {
    return fail(400, 'Invalid request');
  }
  if (!takeFromBudget()) return fail(429, 'The daily image limit is reached, try again tomorrow');

  const description = text(body.description, 1_000);
  const style = text(body.style, 200);
  const prompt = `Place these subjects in a famous global location: ${destination}. Additional Details: ${description}. ${style ? `Style: ${style}` : ''}. Maintain strict subject consistency.`;

  try {
    const upstream = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                ...images.map(({ mimeType, data }) => ({ inlineData: { mimeType, data } })),
                { text: prompt },
              ],
            },
          ],
          generationConfig: {
            responseModalities: ['IMAGE', 'TEXT'],
            imageConfig: { aspectRatio: body.aspectRatio, imageSize: body.resolution },
          },
        }),
        signal: AbortSignal.timeout(110_000),
      },
    );
    if (!upstream.ok || !upstream.body) {
      budget.used -= 1;
      console.error(`Gemini answered ${upstream.status}`);
      return fail(503, 'Image generation is not available right now, try again later');
    }
    return new Response(upstream.body, {
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' },
    });
  } catch {
    return fail(503, 'Gemini did not answer in time');
  }
}
