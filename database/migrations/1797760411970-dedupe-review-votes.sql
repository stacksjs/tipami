-- One vote per person per review. Two quick presses could each find no vote
-- and insert one, so a person could count twice. Keep each person's first
-- vote, make the denormalized total of the reviews that had duplicates agree
-- with what is left, and let the unique index that follows stop it for good.
UPDATE business_reviews
SET helpful_count = (
  SELECT COUNT(DISTINCT customer_id) FROM review_votes v
  WHERE v.business_review_id = business_reviews.id AND v.helpful = 1
)
WHERE id IN (
  SELECT business_review_id FROM review_votes
  GROUP BY business_review_id, customer_id
  HAVING COUNT(*) > 1
);

DELETE FROM review_votes
WHERE id NOT IN (
  SELECT MIN(id) FROM review_votes GROUP BY business_review_id, customer_id
);
