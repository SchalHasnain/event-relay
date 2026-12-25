CREATE TABLE api_keys (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  key_hash    text NOT NULL UNIQUE,
  rate_per_minute int NOT NULL DEFAULT 6000 CHECK (rate_per_minute > 0),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE endpoints (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  api_key_id  uuid NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  url         text NOT NULL,
  secret      text NOT NULL,
  event_types text[] NOT NULL DEFAULT '{}',   -- empty = every type
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX endpoints_by_key ON endpoints (api_key_id) WHERE active;

CREATE TABLE events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  api_key_id      uuid NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  type            text NOT NULL,
  payload         jsonb NOT NULL,
  idempotency_key text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (api_key_id, idempotency_key)
);

CREATE TYPE delivery_status AS ENUM ('pending', 'sending', 'delivered', 'dead');

CREATE TABLE deliveries (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id        uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  endpoint_id     uuid NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  status          delivery_status NOT NULL DEFAULT 'pending',
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_until    timestamptz,
  last_status     int,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  delivered_at    timestamptz
);
CREATE INDEX deliveries_due  ON deliveries (next_attempt_at) WHERE status IN ('pending', 'sending');
CREATE INDEX deliveries_dead ON deliveries (created_at DESC) WHERE status = 'dead';
CREATE INDEX deliveries_event ON deliveries (event_id);
CREATE INDEX deliveries_endpoint ON deliveries (endpoint_id, created_at DESC);
