CREATE TABLE dispatch.customer_prices (
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  customer_id uuid NOT NULL,
  catalog_variant_id uuid,
  normalized_product text NOT NULL CHECK (normalized_product <> ''),
  normalized_brand text NOT NULL DEFAULT '',
  normalized_spec text NOT NULL DEFAULT '',
  normalized_unit text NOT NULL CHECK (normalized_unit <> ''),
  price_cents bigint NOT NULL CHECK (price_cents BETWEEN 1 AND 9007199254740991),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, customer_id) REFERENCES dispatch.parties(account_id, id),
  FOREIGN KEY (account_id, catalog_variant_id) REFERENCES dispatch.catalog_variants(account_id, id)
);

CREATE UNIQUE INDEX customer_prices_variant_uidx ON dispatch.customer_prices
  (account_id, customer_id, catalog_variant_id) WHERE catalog_variant_id IS NOT NULL;
CREATE UNIQUE INDEX customer_prices_external_uidx ON dispatch.customer_prices
  (account_id, customer_id, normalized_product, normalized_brand, normalized_spec, normalized_unit) WHERE catalog_variant_id IS NULL;
CREATE INDEX customer_prices_customer_idx ON dispatch.customer_prices (account_id, customer_id);

ALTER TABLE dispatch.customer_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch.customer_prices FORCE ROW LEVEL SECURITY;
CREATE POLICY account_scope ON dispatch.customer_prices TO dispatch_app
  USING (account_id::text = current_setting('dispatch.account_id', true))
  WITH CHECK (account_id::text = current_setting('dispatch.account_id', true));
REVOKE ALL ON dispatch.customer_prices FROM PUBLIC, dispatch_app;
GRANT SELECT, INSERT, UPDATE (normalized_product, normalized_brand, normalized_spec, normalized_unit, price_cents, updated_at), DELETE
  ON dispatch.customer_prices TO dispatch_app;
GRANT DELETE ON dispatch.text_order_inputs TO dispatch_app;
