-- Farm boxes packed before their payment was written to the ledger: what the
-- member paid is the farm's, with the tax inside the price held for
-- remittance where prices include it (app/Actions/Csa/boxes.ts).
INSERT INTO "ledger_entries" ("uuid", "order_id", "party_type", "party_id", "kind", "amount_cents", "currency", "description", "description_key", "external_reference", "created_at", "updated_at")
SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
  part.order_id, part.party_type, part.party_id, part.kind, part.cents, part.currency, part.description, part.description_key,
  'csa-invoice:' || part.invoice_id, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (
  WITH paid AS (
    SELECT i.id AS invoice_id, o.id AS order_id, o.business_id, lower(i.currency) AS currency, i.amount_cents,
      CASE WHEN m.tax_mode = 'inclusive'
        THEN CAST(ROUND(i.amount_cents - i.amount_cents / (1 + COALESCE(m.default_tax_rate, 0) / 100.0)) AS INTEGER)
        ELSE 0 END AS tax_cents
    FROM "csa_invoices" AS i
    JOIN "csa_boxes" AS b ON b.id = i.csa_box_id
    JOIN "orders" AS o ON o.id = b.order_id
    LEFT JOIN "markets" AS m ON m.id = o.market_id
    WHERE o.status NOT IN ('CANCELLED', 'REFUNDED')
      AND NOT EXISTS (SELECT 1 FROM "ledger_entries" AS l WHERE l.external_reference = 'csa-invoice:' || i.id)
  )
  SELECT invoice_id, order_id, currency, 'business' AS party_type, business_id AS party_id, 'order_revenue' AS kind, amount_cents AS cents, 'Farm share box' AS description, 'farm_box' AS description_key FROM paid
  UNION ALL
  SELECT invoice_id, order_id, currency, 'tax', 0, 'tax_collected', tax_cents, 'Sales tax held for remittance', 'party_tax' FROM paid WHERE tax_cents > 0
  UNION ALL
  SELECT invoice_id, order_id, currency, 'business', business_id, 'tax_withheld', -tax_cents, 'Tax inside the menu price', 'tax_inside' FROM paid WHERE tax_cents > 0
) AS part;
-- A box cancelled before then kept its payment. It earns the next box instead.
UPDATE "csa_invoices" SET "csa_box_id" = NULL
WHERE "csa_box_id" IN (SELECT b.id FROM "csa_boxes" AS b JOIN "orders" AS o ON o.id = b.order_id WHERE o.status IN ('CANCELLED', 'REFUNDED'));
