-- The last Shopify state acted on for each imported order, so repeated or out-of-order webhooks change nothing twice.
CREATE TABLE shopify_orders (ref text PRIMARY KEY, updated_at timestamptz NOT NULL, state jsonb NOT NULL);
-- Changes on Shopify that a person must decide on here, and when the app was removed from the store.
ALTER TABLE shopify ADD COLUMN attention jsonb NOT NULL DEFAULT '[]', ADD COLUMN removed_at timestamptz;
