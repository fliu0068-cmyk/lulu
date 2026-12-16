"""Read-only Lulu memory counters. No owner text, paths or error bodies."""
from pathlib import Path
import json
import sqlite3
import sys


def health(path):
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
    try:
        db.execute("BEGIN")
        def count(query):
            return db.execute(query).fetchone()[0]
        return {
            "active": count("SELECT count(*) FROM memories WHERE status='active'"),
            "vectors": count("SELECT count(*) FROM memory_vectors"),
            "examples": count("SELECT count(*) FROM memory_example_vectors"),
            "reviews_done": count("SELECT count(*) FROM memory_log WHERE kind='review.done'"),
            "unreviewed_owner_turns": count("""SELECT count(*) FROM herder_turns
                WHERE role IN ('owner','answer') AND id > coalesce((SELECT cast(ref AS INTEGER)
                FROM memory_log WHERE kind='review.done' ORDER BY id DESC LIMIT 1),0)"""),
            "jobs": db.execute("""SELECT kind,state,count(*),sum(error IS NOT NULL)
                FROM memory_jobs GROUP BY kind,state ORDER BY kind,state""").fetchall(),
        }
    finally:
        db.close()


if __name__ == "__main__":
    paths = [Path(sys.argv[1])] if len(sys.argv) == 2 else list(Path.home().glob(".lulu-wx-*/herd.db"))
    if len(paths) != 1:
        sys.exit("Select one herd.db explicitly")
    print(json.dumps(health(paths[0])))
