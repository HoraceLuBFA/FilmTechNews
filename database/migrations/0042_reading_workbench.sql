-- Private editorial judgements and immutable material snapshots. No public state is changed.
CREATE TABLE reading_samples (
  id text PRIMARY KEY,
  article_id text NOT NULL REFERENCES articles(id),
  article_revision integer NOT NULL,
  snapshot jsonb NOT NULL,
  decision text CHECK (decision IN ('select','reject','either')),
  reason text NOT NULL DEFAULT '',
  basis text NOT NULL DEFAULT 'full' CHECK (basis IN ('full','summary','original')),
  version integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (article_id, article_revision)
);
CREATE INDEX reading_samples_labels_idx ON reading_samples(updated_at DESC) WHERE decision IS NOT NULL;
CREATE TABLE reading_label_events (
  id bigserial PRIMARY KEY,
  sample_id text NOT NULL REFERENCES reading_samples(id),
  version integer NOT NULL,
  operation text NOT NULL DEFAULT 'label' CHECK (operation IN ('label','undo')),
  before_value jsonb NOT NULL,
  after_value jsonb NOT NULL,
  actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(sample_id,version)
);
CREATE TABLE reading_queues (
  id text PRIMARY KEY,
  title text NOT NULL,
  filters jsonb NOT NULL,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE reading_queue_items (
  queue_id text NOT NULL REFERENCES reading_queues(id),
  sample_id text NOT NULL REFERENCES reading_samples(id),
  ordinal integer NOT NULL,
  skipped boolean NOT NULL DEFAULT false,
  PRIMARY KEY(queue_id,sample_id),
  UNIQUE(queue_id,ordinal)
);
CREATE TABLE reading_batches (
  id text PRIMARY KEY,
  title text NOT NULL,
  samples jsonb NOT NULL,
  selectbench_run_id text REFERENCES selectbench_runs(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
