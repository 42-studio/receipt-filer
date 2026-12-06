-- A short description of the one item bought, when the receipt lists exactly one; the title shows it after the supplier.
ALTER TABLE receipts ADD COLUMN item TEXT;
