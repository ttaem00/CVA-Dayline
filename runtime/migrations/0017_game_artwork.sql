CREATE TABLE IF NOT EXISTS schedule_game_artwork (
  game_key TEXT PRIMARY KEY,
  game_name TEXT NOT NULL,
  image_id TEXT NOT NULL REFERENCES schedule_images(id)
);
