import type { Subject } from '../types';

const MAX_EDGE = 1280;

type GenerateRequest = {
  subjects: Subject[];
  destination: string;
  description: string;
  style: string;
  aspectRatio: string;
  resolution: string;
};

/** Shrinks a photo so that the request stays below the server's body limit. */
async function toUpload({ data, mimeType }: Subject): Promise<{ mimeType: string; data: string }> {
  const image = new Image();
  image.src = `data:${mimeType};base64,${data}`;
  await image.decode();
  const scale = Math.min(1, MAX_EDGE / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(image.naturalWidth * scale);
  canvas.height = Math.round(image.naturalHeight * scale);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is not available');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return { mimeType: 'image/jpeg', data: canvas.toDataURL('image/jpeg', 0.88).split(',')[1] };
}

/** Finds the last image in Gemini's server-sent events and returns it as a data URL. */
export function imageFromEvents(events: string): string {
  let imageUrl = '';
  for (const line of events.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const parts = JSON.parse(line.slice(5)).candidates?.[0]?.content?.parts ?? [];
    for (const { inlineData } of parts) {
      if (inlineData) imageUrl = `data:${inlineData.mimeType};base64,${inlineData.data}`;
    }
  }
  return imageUrl;
}

export async function generateImage({ subjects, ...options }: GenerateRequest): Promise<string> {
  const images = await Promise.all(subjects.map(toUpload));
  const response = await fetch('/api/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ images, ...options }),
  });
  if (!response.ok) {
    const json = await response.json().catch(() => null);
    throw new Error(json?.error ?? `Generation failed (${response.status})`);
  }
  const imageUrl = imageFromEvents(await response.text());
  if (!imageUrl) throw new Error('No image generated');
  return imageUrl;
}
