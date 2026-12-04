-- The open receipts whose reading also fits this receipt's only bank line, as a JSON array of ids. The UI offers to merge them.
ALTER TABLE receipts ADD COLUMN rivals TEXT NOT NULL DEFAULT '[]';
