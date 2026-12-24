/**
 * BRAND-FOODS-BE test helper: real rows of the brand list, loaded as scripts/load-brand-foods.ts loads the whole list
 * (its own checks and statement). Line 1 of list-rows.jsonl.gz says which rows it holds and how they were cut.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import type { PrismaClient } from '@prisma/client';
import { BATCH_SIZE, batchStatement, checkBrandList } from '../../../scripts/load-brand-foods';

const FILE = join(__dirname, 'list-rows.jsonl.gz');

/** Fills brand_foods with the rows; returns how many. */
export async function loadListRows(db: PrismaClient): Promise<number> {
  const rows = checkBrandList(readFileSync(FILE));
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    await db.$queryRaw(batchStatement(rows.slice(i, i + BATCH_SIZE)));
  }
  return rows.length;
}

/** Empties brand_foods again. Each live suite runs on its own copy of the database. */
export const emptyList = (db: PrismaClient) => db.$executeRaw`DELETE FROM "brand_foods"`;
