-- One row per courier fix. A replayed batch could store the same moment
-- twice, and the index on (courier_id, recorded_at) did not stop it. Keep the
-- first row of each moment so the unique index that follows can be built.
DELETE FROM courier_pings
WHERE id NOT IN (
  SELECT MIN(id) FROM courier_pings GROUP BY courier_id, recorded_at
);
