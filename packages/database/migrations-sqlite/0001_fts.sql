CREATE VIRTUAL TABLE `issue_documents_fts` USING fts5(
	`title`,
	`body`,
	content = 'issue_documents',
	content_rowid = 'rowid',
	tokenize = 'trigram'
);
--> statement-breakpoint
CREATE TRIGGER `issue_documents_fts_ai` AFTER INSERT ON `issue_documents` BEGIN
	INSERT INTO `issue_documents_fts`(`rowid`, `title`, `body`)
	VALUES (new.`rowid`, new.`title`, new.`body`);
END;
--> statement-breakpoint
CREATE TRIGGER `issue_documents_fts_ad` AFTER DELETE ON `issue_documents` BEGIN
	INSERT INTO `issue_documents_fts`(`issue_documents_fts`, `rowid`, `title`, `body`)
	VALUES ('delete', old.`rowid`, old.`title`, old.`body`);
END;
--> statement-breakpoint
CREATE TRIGGER `issue_documents_fts_au` AFTER UPDATE ON `issue_documents` BEGIN
	INSERT INTO `issue_documents_fts`(`issue_documents_fts`, `rowid`, `title`, `body`)
	VALUES ('delete', old.`rowid`, old.`title`, old.`body`);
	INSERT INTO `issue_documents_fts`(`rowid`, `title`, `body`)
	VALUES (new.`rowid`, new.`title`, new.`body`);
END;
