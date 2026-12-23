-- The site's own photographs were re-encoded as WebP and the AVIF and JPEG
-- files removed. Reviews seeded before that still point at the old names.
UPDATE "review_photos" SET "url" = substr("url", 1, length("url") - 5) || '.webp'
WHERE "url" LIKE '/img/photos/photo-%-sm.avif' OR "url" LIKE '/img/photos/photo-%-sm.jpeg';
UPDATE "review_photos" SET "url" = substr("url", 1, length("url") - 4) || '.webp'
WHERE "url" LIKE '/img/photos/photo-%-sm.jpg';
