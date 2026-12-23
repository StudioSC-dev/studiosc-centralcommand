-- Dead-man alert state per lab source — ../../../integrations/homelab-telemetry.md
-- Phase 3 (D8, D14). A row exists only while a source has an alert outstanding:
-- it is upserted when "Lab offline" or a reminder is sent and deleted when
-- "Lab back online" is sent. In D1, not KV, because the check must read back
-- exactly what the previous run wrote: KV reads are eventually consistent, and a
-- stale read would repeat an alert.
--
-- `state` is JSON `{"staleLastSeenAt": <ms>, "lastSentAt": <ms>}`. ON DELETE
-- CASCADE so revoking a source (services/lab.ts deleteLabSource) needs no change.
-- Hand-written — drizzle metadata stops at 0016, do not run `drizzle-kit generate`.
CREATE TABLE `lab_alert_states` (
	`source_id` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`source_id`) REFERENCES `lab_sources`(`id`) ON UPDATE no action ON DELETE cascade
);
