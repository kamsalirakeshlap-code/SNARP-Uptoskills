ALTER TABLE reels
  ADD COLUMN processing_status VARCHAR(12) NOT NULL DEFAULT 'queued',
  ADD COLUMN processing_attempts SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN processing_error TEXT,
  ADD COLUMN processing_retry_at TIMESTAMPTZ,
  ADD COLUMN processing_started_at TIMESTAMPTZ,
  ADD COLUMN processed_video_urls JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN processed_file_ids TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE reels ADD CONSTRAINT reels_processing_status_check
  CHECK (processing_status IN ('queued', 'processing', 'ready', 'failed'));
UPDATE reels SET processing_status = 'ready';
CREATE INDEX reels_processing_queue_idx ON reels (processing_retry_at, id)
  WHERE processing_status IN ('queued', 'processing');

ALTER TABLE story_media
  ADD COLUMN processing_status VARCHAR(12) NOT NULL DEFAULT 'queued',
  ADD COLUMN processing_attempts SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN processing_error TEXT,
  ADD COLUMN processing_retry_at TIMESTAMPTZ,
  ADD COLUMN processing_started_at TIMESTAMPTZ,
  ADD COLUMN data_360 BYTEA,
  ADD COLUMN data_480 BYTEA,
  ADD COLUMN thumbnail_data BYTEA;

ALTER TABLE story_media ADD CONSTRAINT story_media_processing_status_check
  CHECK (processing_status IN ('queued', 'processing', 'ready', 'failed'));
UPDATE story_media SET processing_status = 'ready';
ALTER TABLE story_media ALTER COLUMN data_360 SET STORAGE EXTERNAL;
ALTER TABLE story_media ALTER COLUMN data_480 SET STORAGE EXTERNAL;
ALTER TABLE story_media ALTER COLUMN thumbnail_data SET STORAGE EXTERNAL;
CREATE INDEX story_media_processing_queue_idx ON story_media (processing_retry_at, id)
  WHERE processing_status IN ('queued', 'processing');
