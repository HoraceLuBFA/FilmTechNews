-- Asset validation is independent of article text, scores and publication revisions.
CREATE TABLE image_health (
  url_hash text PRIMARY KEY CHECK (length(url_hash) = 64),
  url text NOT NULL,
  source_id text REFERENCES sources(id) ON DELETE SET NULL,
  state text NOT NULL CHECK (state IN ('pending', 'ready', 'unavailable', 'rejected')),
  width integer,
  height integer,
  error_code text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  checked_at timestamptz,
  last_success_at timestamptz,
  next_retry_at timestamptz,
  checking_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX image_health_retry_idx ON image_health(next_retry_at)
  WHERE state IN ('pending', 'unavailable') AND next_retry_at IS NOT NULL;
