-- Stacks may create this trait table before the model's CREATE TABLE runs.
ALTER TABLE "taggables" ADD COLUMN "order" INTEGER NOT NULL DEFAULT 0;
