CREATE TABLE `analysis_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`task_type` text NOT NULL,
	`repository_id` text,
	`subject_number` integer,
	`subject_revision` text NOT NULL,
	`policy_version` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`priority` integer DEFAULT 0 NOT NULL,
	`payload` text NOT NULL,
	`pending_payload` text,
	`lease_owner` text,
	`lease_expires_at` integer,
	`heartbeat_at` integer,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`max_attempts` integer DEFAULT 3 NOT NULL,
	`next_attempt_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`last_error_category` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `analysis_tasks_dedupe_key_unique` ON `analysis_tasks` (`dedupe_key`);--> statement-breakpoint
CREATE INDEX `analysis_tasks_claim_idx` ON `analysis_tasks` (`status`,`next_attempt_at`,`priority`);--> statement-breakpoint
CREATE INDEX `analysis_tasks_lease_expiry_idx` ON `analysis_tasks` (`lease_expires_at`);--> statement-breakpoint
CREATE TABLE `audit_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`actor` text DEFAULT '' NOT NULL,
	`action` text NOT NULL,
	`target` text,
	`detail` text DEFAULT '{}' NOT NULL,
	`ip` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `audit_logs_created_idx` ON `audit_logs` (`created_at`);--> statement-breakpoint
CREATE TABLE `external_publications` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`external_object_id` text,
	`channel` text NOT NULL,
	`check_run_completed_at` integer,
	`issue_comment_pending_attempt_id` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `analysis_tasks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `external_publications_idempotency_unique` ON `external_publications` (`idempotency_key`);--> statement-breakpoint
CREATE INDEX `external_publications_pending_check_idx` ON `external_publications` (`updated_at`,`id`) WHERE "external_publications"."channel" = 'check_run' and "external_publications"."check_run_completed_at" is null;--> statement-breakpoint
CREATE INDEX `external_publications_pending_issue_comment_idx` ON `external_publications` (`updated_at`,`id`) WHERE "external_publications"."channel" = 'github_issue_comment' and "external_publications"."issue_comment_pending_attempt_id" is not null;--> statement-breakpoint
CREATE TABLE `github_installations` (
	`id` text PRIMARY KEY NOT NULL,
	`github_installation_id` text NOT NULL,
	`account_login` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `github_installations_external_id_unique` ON `github_installations` (`github_installation_id`);--> statement-breakpoint
CREATE TABLE `issue_documents` (
	`id` text PRIMARY KEY NOT NULL,
	`repository_id` text,
	`issue_number` integer NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`versions` text DEFAULT '[]' NOT NULL,
	`error_codes` text DEFAULT '[]' NOT NULL,
	`paths` text DEFAULT '[]' NOT NULL,
	`languages` text DEFAULT '[]' NOT NULL,
	`has_stack_trace` integer DEFAULT false NOT NULL,
	`has_reproduction` integer DEFAULT false NOT NULL,
	`content_hash` text,
	`indexed_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `issue_documents_repo_issue_unique` ON `issue_documents` (`repository_id`,`issue_number`);--> statement-breakpoint
CREATE TABLE `label_rules` (
	`id` text PRIMARY KEY NOT NULL,
	`key` text NOT NULL,
	`label` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `label_rules_key_unique` ON `label_rules` (`key`);--> statement-breakpoint
CREATE TABLE `model_role_policies` (
	`id` text PRIMARY KEY NOT NULL,
	`role` text NOT NULL,
	`version` text NOT NULL,
	`candidates` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `model_role_policies_role_version_unique` ON `model_role_policies` (`role`,`version`);--> statement-breakpoint
CREATE TABLE `outbox_events` (
	`id` text PRIMARY KEY NOT NULL,
	`topic` text NOT NULL,
	`aggregate_id` text NOT NULL,
	`payload` text NOT NULL,
	`available_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`published_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `outbox_events_publish_idx` ON `outbox_events` (`published_at`,`available_at`);--> statement-breakpoint
CREATE TABLE `provider_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`name` text NOT NULL,
	`encrypted_credential` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_accounts_provider_name_unique` ON `provider_accounts` (`provider`,`name`);--> statement-breakpoint
CREATE TABLE `pull_request_auto_merges` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`repository_id` text NOT NULL,
	`installation_id` text NOT NULL,
	`repository_full_name` text NOT NULL,
	`pull_number` integer NOT NULL,
	`head_sha` text NOT NULL,
	`method` text DEFAULT 'squash' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`reason` text DEFAULT 'awaiting_checks' NOT NULL,
	`message` text,
	`merge_commit_sha` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`completed_at` integer,
	FOREIGN KEY (`task_id`) REFERENCES `analysis_tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "pull_request_auto_merges_pull_positive" CHECK("pull_request_auto_merges"."pull_number" > 0),
	CONSTRAINT "pull_request_auto_merges_attempts_nonnegative" CHECK("pull_request_auto_merges"."attempts" >= 0),
	CONSTRAINT "pull_request_auto_merges_method_valid" CHECK("pull_request_auto_merges"."method" in ('merge', 'squash', 'rebase')),
	CONSTRAINT "pull_request_auto_merges_status_valid" CHECK("pull_request_auto_merges"."status" in ('pending', 'waiting', 'blocked', 'merged', 'canceled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `pull_request_auto_merges_task_unique` ON `pull_request_auto_merges` (`task_id`);--> statement-breakpoint
CREATE INDEX `pull_request_auto_merges_pending_idx` ON `pull_request_auto_merges` (`next_attempt_at`,`id`) WHERE "pull_request_auto_merges"."status" in ('pending', 'waiting', 'blocked');--> statement-breakpoint
CREATE INDEX `pull_request_auto_merges_repository_idx` ON `pull_request_auto_merges` (`repository_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `repo_memory` (
	`id` text PRIMARY KEY NOT NULL,
	`repository_id` text,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`content` text NOT NULL,
	`source_type` text,
	`source_ref` text,
	`consolidated` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `repo_memory_repo_kind_idx` ON `repo_memory` (`repository_id`,`kind`);--> statement-breakpoint
CREATE INDEX `repo_memory_consolidated_idx` ON `repo_memory` (`consolidated`);--> statement-breakpoint
CREATE TABLE `repositories` (
	`id` text PRIMARY KEY NOT NULL,
	`github_id` text NOT NULL,
	`owner` text NOT NULL,
	`name` text NOT NULL,
	`installation_id` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `repositories_github_id_unique` ON `repositories` (`github_id`);--> statement-breakpoint
CREATE TABLE `repository_grants` (
	`user_login` text NOT NULL,
	`repository_id` text NOT NULL,
	`access` text DEFAULT 'view' NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	PRIMARY KEY(`user_login`, `repository_id`),
	FOREIGN KEY (`user_login`) REFERENCES `users`(`login`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `repository_grants_repo_idx` ON `repository_grants` (`repository_id`);--> statement-breakpoint
CREATE TABLE `repository_settings` (
	`repository_id` text NOT NULL,
	`key` text NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	PRIMARY KEY(`repository_id`, `key`),
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `repository_settings_repo_idx` ON `repository_settings` (`repository_id`);--> statement-breakpoint
CREATE TABLE `scan_configs` (
	`repository_id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`interval_minutes` integer DEFAULT 1440 NOT NULL,
	`max_issues` integer DEFAULT 50 NOT NULL,
	`max_prs` integer DEFAULT 20 NOT NULL,
	`auto_analyze_issues` integer DEFAULT true NOT NULL,
	`auto_analyze_prs` integer DEFAULT true NOT NULL,
	`create_tracking_issues` integer DEFAULT false NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `scan_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`repository_id` text,
	`started_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`finished_at` integer,
	`status` text DEFAULT 'running' NOT NULL,
	`trigger` text DEFAULT 'scheduled' NOT NULL,
	`scanned_issues` integer DEFAULT 0 NOT NULL,
	`scanned_prs` integer DEFAULT 0 NOT NULL,
	`created_issue_tasks` integer DEFAULT 0 NOT NULL,
	`created_pr_tasks` integer DEFAULT 0 NOT NULL,
	`created_tracking_issues` integer DEFAULT 0 NOT NULL,
	`skipped` integer DEFAULT 0 NOT NULL,
	`error` text,
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `scan_runs_repo_started_idx` ON `scan_runs` (`repository_id`,`started_at`);--> statement-breakpoint
CREATE TABLE `scan_tracking` (
	`id` text PRIMARY KEY NOT NULL,
	`repository_id` text,
	`subject_type` text NOT NULL,
	`subject_number` integer NOT NULL,
	`tracking_issue_number` integer NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `scan_tracking_repo_subject_unique` ON `scan_tracking` (`repository_id`,`subject_type`,`subject_number`);--> statement-breakpoint
CREATE TABLE `subject_results` (
	`id` text PRIMARY KEY NOT NULL,
	`subject_type` text NOT NULL,
	`subject_number` integer NOT NULL,
	`repository_full_name` text NOT NULL,
	`revision` text NOT NULL,
	`task_id` text,
	`result` text NOT NULL,
	`published` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `analysis_tasks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `subject_results_task_unique` ON `subject_results` (`task_id`);--> statement-breakpoint
CREATE INDEX `subject_results_type_number_idx` ON `subject_results` (`subject_type`,`subject_number`,`created_at`);--> statement-breakpoint
CREATE TABLE `system_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `system_settings_key_idx` ON `system_settings` (`key`);--> statement-breakpoint
CREATE TABLE `task_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`attempt_number` integer NOT NULL,
	`worker_id` text NOT NULL,
	`started_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`finished_at` integer,
	`error_category` text,
	FOREIGN KEY (`task_id`) REFERENCES `analysis_tasks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `task_attempts_task_number_unique` ON `task_attempts` (`task_id`,`attempt_number`);--> statement-breakpoint
CREATE TABLE `task_events` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`event_type` text NOT NULL,
	`data` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `analysis_tasks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `task_events_task_created_idx` ON `task_events` (`task_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `user_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_login` text NOT NULL,
	`token_hash` text NOT NULL,
	`auth_method` text NOT NULL,
	`issued_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`expires_at` integer NOT NULL,
	`last_seen_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`revoked_at` integer,
	`user_agent` text,
	`ip` text,
	FOREIGN KEY (`user_login`) REFERENCES `users`(`login`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_sessions_token_hash_unique` ON `user_sessions` (`token_hash`);--> statement-breakpoint
CREATE INDEX `user_sessions_user_revoked_idx` ON `user_sessions` (`user_login`,`revoked_at`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`login` text NOT NULL,
	`display_name` text DEFAULT '' NOT NULL,
	`is_admin` integer DEFAULT false NOT NULL,
	`is_read_only` integer DEFAULT false NOT NULL,
	`password_hash` text,
	`totp_secret` text,
	`totp_enabled` integer DEFAULT false NOT NULL,
	`last_login_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_login_unique` ON `users` (`login`);--> statement-breakpoint
CREATE TABLE `webhook_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`delivery_id` text NOT NULL,
	`event_name` text NOT NULL,
	`payload` text NOT NULL,
	`received_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`processed_at` integer,
	`processing_status` text DEFAULT 'received' NOT NULL,
	`task_id` text,
	`outcome_reason` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `webhook_deliveries_delivery_id_unique` ON `webhook_deliveries` (`delivery_id`);