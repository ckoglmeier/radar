-- Migration 094: single Art & collectibles room
-- Why: lazy room creation must be race-safe, so at most one room may carry the collection library kind in its object-shaped cols envelope.
CREATE UNIQUE INDEX IF NOT EXISTS idx_rooms_art_collectibles_library
  ON rooms ((cols->>'kind'))
  WHERE cols->>'kind' = 'art_collectibles_library';
