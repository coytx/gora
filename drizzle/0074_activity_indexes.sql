CREATE INDEX IF NOT EXISTS `sub_chats_chat_id_updated_idx` ON `sub_chats` (`chat_id`,`updated_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `runs_chat_id_updated_idx` ON `runs` (`chat_id`,`updated_at`);
