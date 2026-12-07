import { z } from 'zod';

const name = z.string().trim().min(1);
export const paragraphLocation = z.object({ chapterId: name, paragraphIndex: z.number().int().nonnegative() });
export const checkTerms = paragraphLocation.extend({ draft: z.string().optional() });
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

const termFields = z.object({
  targetTerm: name.nullable().optional(), priority: z.number().int().min(0).max(10).optional(),
  entityType: name.nullable().optional(), suggestion: z.string().nullable().optional(),
  status: z.enum(['pending', 'confirmed', 'excluded']).optional(),
});
export const createTerm = termFields.extend({ sourceTerm: name });
export const editTerm = termFields.extend({ version: name });
export const termTranslation = z.object({ termId: name, version: name, targetTerm: name });
export const termBatch = z.object({ items: z.array(z.unknown()).min(1) });
