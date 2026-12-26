import { WearableMetricType, WearableProvider } from '@prisma/client';
import { z } from 'zod';
import { IngestSampleSchema } from './ingest-samples.dto';

/**
 * Body of `PUT /v1/wearables/samples/weights`: every weight Apple Health has now between `from` and
 * `to`, both instants included. What is stored in that window and not in the list is removed, so a
 * phone with more than 250 weights sends smaller windows, never a list that is cut off.
 */
export const MAX_REPLACE_WEIGHTS = 250;
/** 31 days, and the hour a month gains when the clocks go back. */
const MAX_WINDOW_MS = (31 * 24 + 1) * 3_600_000;
/** How far the clock of a phone may run ahead. */
const MAX_AHEAD_MS = 10 * 60_000;

// `abort`: without it a time that cannot be read still reaches the checks below, as a string.
const IsoInstant = z.iso.datetime({ offset: true, abort: true }).transform((s) => new Date(s));

export const ReplaceWeightsBodySchema = z
  .object({
    connectionId: z.guid(),
    from: IsoInstant,
    to: IsoInstant,
    // At least one, never "remove all": iOS does not tell an app that reading was switched off, it
    // only hands over nothing. An empty list would take every weight of such a client away.
    samples: z.array(IngestSampleSchema).min(1).max(MAX_REPLACE_WEIGHTS),
  })
  .strict()
  .superRefine((body, ctx) => {
    const refuse = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: 'custom', path, message });
    if (body.from >= body.to) refuse(['from'], 'from must be before to');
    if (body.to.getTime() - body.from.getTime() > MAX_WINDOW_MS) {
      refuse(['to'], 'window (to - from) must be at most 31 days and 1 hour');
    }
    if (body.to.getTime() > Date.now() + MAX_AHEAD_MS) {
      refuse(['to'], 'to must not be later than ten minutes from now');
    }
    body.samples.forEach((s, i) => {
      if (s.connectionId !== body.connectionId) {
        refuse(['samples', i, 'connectionId'], 'must be the connectionId of the request');
      }
      if (s.provider !== WearableProvider.APPLE_HEALTHKIT) {
        refuse(['samples', i, 'provider'], 'must be APPLE_HEALTHKIT');
      }
      if (s.metric !== WearableMetricType.BODY_WEIGHT_KG) {
        refuse(['samples', i, 'metric'], 'must be BODY_WEIGHT_KG');
      }
      if (s.startAt < body.from || s.startAt > body.to) {
        refuse(['samples', i, 'startAt'], 'must be inside from..to');
      }
    });
  });
