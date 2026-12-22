CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`path` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `projects_path_unique` ON `projects` (`path`);--> statement-breakpoint
CREATE TABLE `token_ledger` (
	`span_id` text PRIMARY KEY NOT NULL,
	`recorded_at` integer NOT NULL,
	`input_tokens` integer,
	`output_tokens` integer,
	CONSTRAINT "input_nonnegative" CHECK("token_ledger"."input_tokens" >= 0),
	CONSTRAINT "output_nonnegative" CHECK("token_ledger"."output_tokens" >= 0)
);
--> statement-breakpoint
CREATE INDEX `ledger_by_time` ON `token_ledger` (`recorded_at`);--> statement-breakpoint
-- Keep existing conversations and their cascading children intact during the migration.
ALTER TABLE conversations ADD COLUMN project_id text REFERENCES projects(id);
--> statement-breakpoint
ALTER TABLE conversations ADD COLUMN mode text DEFAULT 'legacy' NOT NULL
  CONSTRAINT conversation_mode CHECK (
    (mode = 'project' AND project_id IS NOT NULL) OR
    (mode IN ('workflow', 'legacy') AND project_id IS NULL)
  );
--> statement-breakpoint
CREATE INDEX conversations_by_project ON conversations (project_id, updated_at);
--> statement-breakpoint
CREATE TRIGGER conversations_binding_fixed BEFORE UPDATE OF mode, project_id ON conversations
WHEN (NEW.mode IS NOT OLD.mode OR NEW.project_id IS NOT OLD.project_id)
  AND NOT (OLD.mode = 'legacy' AND NEW.mode = 'project')
BEGIN
  SELECT RAISE(ABORT, 'conversation binding is immutable');
END;
--> statement-breakpoint
-- Suppressed or unavailable historical usage remains unknown.
INSERT INTO token_ledger (span_id, recorded_at, input_tokens, output_tokens)
SELECT span_id, ended_at,
  CASE WHEN json_type(payload, '$.data.usage.inputTokens') = 'integer'
    AND json_extract(payload, '$.data.usage.inputTokens') >= 0
    THEN json_extract(payload, '$.data.usage.inputTokens') END,
  CASE WHEN json_type(payload, '$.data.usage.outputTokens') = 'integer'
    AND json_extract(payload, '$.data.usage.outputTokens') >= 0
    THEN json_extract(payload, '$.data.usage.outputTokens') END
FROM spans WHERE kind = 'LLMGeneration' AND ended_at IS NOT NULL;
