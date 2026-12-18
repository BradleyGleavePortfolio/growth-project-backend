-- Reverse of 20270502012700_brand_foods (BRAND-TABLE-BE): drops brand_foods with its key and both indexes. Loses
-- any loaded brand rows (none at the deploy that adds it); nothing else is touched.
DROP TABLE IF EXISTS "brand_foods";
