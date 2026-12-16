CREATE TABLE `__new_task_questions` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text,
	`project_id` text NOT NULL,
	`orchestrator_chat_id` text NOT NULL,
	`sub_chat_id` text,
	`run_id` text,
	`root_run_id` text,
	`tool_use_id` text,
	`source` text NOT NULL,
	`questions_json` text DEFAULT '[]' NOT NULL,
	`risk` text DEFAULT 'normal' NOT NULL,
	`risk_reasons` text,
	`default_answer` text,
	`state` text DEFAULT 'open' NOT NULL,
	`routed_to` text DEFAULT 'main' NOT NULL,
	`answer_json` text,
	`answered_by` text,
	`rationale` text,
	`owner_question_json` text,
	`created_at` integer NOT NULL,
	`main_deadline_at` integer,
	`escalated_at` integer,
	`answered_at` integer,
	FOREIGN KEY (`task_id`) REFERENCES `project_tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`orchestrator_chat_id`) REFERENCES `chats`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "task_questions_state_check" CHECK("state" IN ('open', 'answered', 'escalated', 'cancelled', 'orphaned'))
);
--> statement-breakpoint
INSERT INTO `__new_task_questions`(`id`, `task_id`, `project_id`, `orchestrator_chat_id`, `sub_chat_id`, `run_id`, `root_run_id`, `tool_use_id`, `source`, `questions_json`, `risk`, `risk_reasons`, `default_answer`, `state`, `routed_to`, `answer_json`, `answered_by`, `rationale`, `owner_question_json`, `created_at`, `main_deadline_at`, `escalated_at`, `answered_at`) SELECT `id`, `task_id`, `project_id`, `orchestrator_chat_id`, `sub_chat_id`, `run_id`, `root_run_id`, `tool_use_id`, `source`, `questions_json`, `risk`, `risk_reasons`, `default_answer`, `state`, `routed_to`, `answer_json`, `answered_by`, `rationale`, `owner_question_json`, `created_at`, `main_deadline_at`, `escalated_at`, `answered_at` FROM `task_questions`;
--> statement-breakpoint
DROP TABLE `task_questions`;
--> statement-breakpoint
ALTER TABLE `__new_task_questions` RENAME TO `task_questions`;
--> statement-breakpoint
CREATE INDEX `task_questions_orchestrator_state_idx` ON `task_questions` (`orchestrator_chat_id`,`state`);
--> statement-breakpoint
CREATE INDEX `task_questions_task_idx` ON `task_questions` (`task_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `task_questions_tool_use_idx` ON `task_questions` (`tool_use_id`);
