ALTER TABLE `ingestion_runs` ADD `quotaPenalty` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `ingestion_runs` ADD `quotaPenaltyUpdatedAt` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `lastFetchFailedAt` integer;--> statement-breakpoint
ALTER TABLE `ingestion_runs` ADD `lastSpotifyAttemptAt` integer;
