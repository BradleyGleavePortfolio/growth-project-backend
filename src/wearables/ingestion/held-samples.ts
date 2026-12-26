import { Prisma } from '@prisma/client';

/**
 * HEALTH-RESEND-BE: records that a coach's wearable prompt names.
 *
 * A prompt keeps the samples it was made from (community_wearable_prompt_sources), and the database
 * refuses to delete such a sample. The ingest replaces a record that comes again by deleting it
 * first, so for these the new value is written into the stored sample instead. The prompt keeps its
 * source, and the value the coach saw stands in the source itself (`observedValue`).
 */

type Row = Prisma.WearableSampleCreateManyInput;

/** True when a delete of samples was refused because a prompt names one of them. */
export function heldByPrompt(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    err.code === 'P2003' &&
    `${JSON.stringify(err.meta)} ${err.message}`.includes(
      'community_wearable_prompt_sources_sampleId_fkey',
    )
  );
}

/** What makes a stored and an incoming sample one record of the source. */
const recordOf = (r: Pick<Row, 'user_id' | 'provider' | 'metric' | 'source_record_id'>) =>
  JSON.stringify([r.user_id, r.provider, r.metric, r.source_record_id]);

/**
 * Take the stored version of the incoming records away, before they are inserted: samples no prompt
 * names are deleted, a named one becomes an incoming sample of the same record. Answers how many
 * were written that way, and `finish`, to be called after the insert: it is for a record that has
 * fewer samples now, or whose new time another record holds already.
 */
export async function replaceHeldRecords(
  tx: Prisma.TransactionClient,
  where: Prisma.WearableSampleWhereInput,
  rows: Row[],
): Promise<{ written: number; finish: () => Promise<void> }> {
  const stored = await tx.wearableSample.findMany({
    where,
    orderBy: [{ start_at: 'asc' }, { id: 'asc' }],
  });
  const sources = await tx.communityWearablePromptSource.findMany({
    where: { sampleId: { in: stored.map((s) => s.id) } },
    select: { sampleId: true },
  });
  const named = new Set(sources.map((s) => s.sampleId));
  const free = stored.filter((s) => !named.has(s.id)).map((s) => s.id);
  await tx.wearableSample.deleteMany({ where: { id: { in: free } } });

  // The first of two incoming samples with one key counts, as in the insert.
  const incoming = new Map<string, Row>();
  for (const row of rows) if (!incoming.has(row.dedup_key)) incoming.set(row.dedup_key, row);

  let written = 0;
  const write = async (id: string, row: Row) => {
    incoming.delete(row.dedup_key);
    await tx.wearableSample.update({ where: { id }, data: { ...row, recorded_at: new Date() } });
    written += 1;
  };

  // Same record, same time: the new value goes into the stored sample.
  const moved: typeof stored = [];
  for (const sample of stored.filter((s) => named.has(s.id))) {
    const row = incoming.get(sample.dedup_key);
    if (row && recordOf(row) === recordOf(sample)) await write(sample.id, row);
    else moved.push(sample);
  }

  // Another time: free the old keys first (they are unique), then take a new one of the record.
  for (const { id } of moved) {
    await tx.wearableSample.update({ where: { id }, data: { dedup_key: `moved:${id}` } });
  }
  const taken = await tx.wearableSample.findMany({
    where: { dedup_key: { in: [...incoming.keys()] } },
    select: { dedup_key: true },
  });
  for (const { dedup_key } of taken) incoming.delete(dedup_key);
  const left: typeof stored = [];
  for (const sample of moved) {
    const row = [...incoming.values()].find((r) => recordOf(r) === recordOf(sample));
    if (row) await write(sample.id, row);
    else left.push(sample);
  }

  return {
    written,
    finish: async () => {
      for (const sample of left) {
        // The source goes on to the sample that stands for the record now; nothing counts twice.
        const keys = rows.filter((r) => recordOf(r) === recordOf(sample)).map((r) => r.dedup_key);
        const { id: sampleId } = await tx.wearableSample.findFirstOrThrow({
          where: { dedup_key: { in: keys } },
          orderBy: { start_at: 'asc' },
          select: { id: true },
        });
        await tx.communityWearablePromptSource.updateMany({
          where: { sampleId: sample.id },
          data: { sampleId },
        });
        await tx.wearableSample.delete({ where: { id: sample.id } });
      }
    },
  };
}
