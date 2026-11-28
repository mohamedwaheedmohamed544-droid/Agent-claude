-- 008: Recurring scheduled tasks ("every Sunday at 9:00, prepare the KPI report").
--
-- Additive only. Manual rollback:
--   DROP TABLE IF EXISTS scheduled_tasks;

CREATE TABLE scheduled_tasks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  -- The schedule runs on behalf of its creator, with the creator's role checked at every run.
  created_by    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title         text NOT NULL,
  prompt        text NOT NULL,
  frequency     text NOT NULL CHECK (frequency IN ('daily','weekdays','weekly','monthly')),
  weekday       int CHECK (weekday BETWEEN 0 AND 6),          -- 0 = Sunday (weekly)
  day_of_month  int CHECK (day_of_month BETWEEN 1 AND 28),    -- monthly
  time_of_day   text NOT NULL CHECK (time_of_day ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  timezone      text NOT NULL DEFAULT 'Asia/Riyadh',
  enabled       boolean NOT NULL DEFAULT true,
  next_run_at   timestamptz NOT NULL,
  last_run_at   timestamptz,
  last_task_id  uuid REFERENCES tasks(id) ON DELETE SET NULL,
  last_error    text,
  run_count     int NOT NULL DEFAULT 0,
  source        text,                                         -- e.g. workflow key it was created from
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX scheduled_tasks_due_idx ON scheduled_tasks(next_run_at) WHERE enabled;
CREATE INDEX scheduled_tasks_ws_idx ON scheduled_tasks(workspace_id, created_at DESC);
