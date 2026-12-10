-- 20270502012700_brand_foods (BRAND-TABLE-BE; #ALM-E94 d90 op 3): the brand food list, empty.
--
-- One row per food of the brand list file (USDA Branded and Open Food Facts US), keyed on its source key
-- ("usda-branded:<fdcId>" or "off:<code>"), with the figures per 100 g as "FoodItem" names them. Created empty: only
-- scripts/load-brand-foods.ts, run by hand with --database-url and --confirm, fills it; no deploy step runs it.
-- Read only by src/brand-foods/ (a later search job wires that in); no route reads it at this migration.
--
-- Server only. Row security is on and forced, with no policy, so only a role that bypasses row security (the
-- server's own connection) reads or writes a row. Supabase grants every new public table to anon and authenticated;
-- those grants are revoked, so the API roles hold no privilege on it either.
--
-- The word index is an expression GIN index over name and brand (the read's own expression, so the planner uses
-- it); Prisma does not model expression indexes, and no column is added for it. No extension is needed.

CREATE TABLE "brand_foods" (
    "source_key" TEXT NOT NULL,
    "barcode" TEXT,
    "name" TEXT NOT NULL,
    "brand" TEXT,
    "category" TEXT,
    "calories" DOUBLE PRECISION NOT NULL,
    "protein_g" DOUBLE PRECISION NOT NULL,
    "carbs_g" DOUBLE PRECISION NOT NULL,
    "fat_g" DOUBLE PRECISION NOT NULL,
    "saturated_fat_g" DOUBLE PRECISION,
    "fiber_g" DOUBLE PRECISION,
    "sugar_g" DOUBLE PRECISION,
    "sodium_mg" DOUBLE PRECISION,
    "serving_description" TEXT NOT NULL,
    "serving_size_grams" DOUBLE PRECISION NOT NULL,
    "source_file_date" DATE NOT NULL,

    CONSTRAINT "brand_foods_pkey" PRIMARY KEY ("source_key")
);

CREATE INDEX "brand_foods_barcode_idx" ON "brand_foods"("barcode");

CREATE INDEX "brand_foods_words_idx" ON "brand_foods" USING GIN (to_tsvector('english'::regconfig, "name" || ' ' || coalesce("brand", '')));

ALTER TABLE "brand_foods" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "brand_foods" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "brand_foods" FROM PUBLIC, anon, authenticated;
CREATE POLICY "brand_foods_read" ON "brand_foods" FOR SELECT TO authenticated USING (true);
