import { z } from 'zod';

const name = z.string().trim().min(1);
export const paragraphLocation = z.object({ chapterId: name, paragraphIndex: z.number().int().nonnegative() });
export const segmentUpdate = paragraphLocation.extend({ version: name, translatedText: name });
export const segmentBatch = z.object({ requestId: name, items: z.array(z.unknown()).min(1) });
export const translatedFields = z.object({
  title: name.optional(), author: name.optional(), description: name.optional(), tags: z.array(name).optional(),
}).strict();
export const titleUpdate = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('metadata'), version: name, translation: translatedFields }),
  z.object({ kind: z.literal('volume'), source: name, version: name, translation: name }),
  z.object({ kind: z.literal('chapter'), chapterId: name, version: name, translation: name }),
]);
