CREATE TABLE IF NOT EXISTS restored_copy_images (
    message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    images_json TEXT NOT NULL CHECK (json_valid(images_json) AND json_type(images_json) = 'array')
);
