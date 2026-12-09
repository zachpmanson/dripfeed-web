package main

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
)

func TestProtectedFeedMigrationFromFulltextPreview(t *testing.T) {
	path := filepath.Join(t.TempDir(), "v3.sqlite")
	old, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if _, err := old.Exec(schema + unreadTotalsMigration + fulltextMigration + `
INSERT INTO feeds(url,full_text_enabled) VALUES ('https://old.invalid/rss',1);
INSERT INTO articles(feed_id,item_key,title,url,content) VALUES (1,'unread','Unread','','old body');
INSERT INTO article_fulltext(article_id,html,base_url) VALUES (1,'<p>Kept</p>','https://old.invalid/story');
`); err != nil {
		t.Fatal(err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	db := dbForTest(t, path)
	ctx := context.Background()
	var count int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM feed_credentials`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("credential table not empty and usable: %d, %v", count, err)
	}
	service := fulltextService{db: db}
	if text, err := service.get(ctx, 1); err != nil || text.HTML != "<p>Kept</p>" {
		t.Fatalf("v3 upgrade lost the fulltext: %+v, %v", text, err)
	}
}

func TestFulltextMigrationFromUnreadPreview(t *testing.T) {
	path := filepath.Join(t.TempDir(), "v2.sqlite")
	old, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if _, err := old.Exec(schema + unreadTotalsMigration + `
INSERT INTO feeds(url) VALUES ('https://old.invalid/rss');
INSERT INTO articles(feed_id,item_key,title,url,content) VALUES (1,'unread','Unread','','old body');
INSERT INTO changes(seq,kind,entity_id,op) VALUES (12,'feed',2,'delete');
`); err != nil {
		t.Fatal(err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	db := dbForTest(t, path)
	snapshot, err := bootstrap(context.Background(), db, 1)
	if err != nil || snapshot.Cursor != 12 || len(snapshot.Feeds) != 1 ||
		snapshot.Feeds[0].FullTextEnabled || snapshot.UnreadCounts[1] != 1 || len(snapshot.Articles) != 1 {
		t.Fatalf("v2 upgrade did not keep the catalog and totals: %+v, %v", snapshot, err)
	}
}

func TestUnreadTotalsMigration(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "v1.sqlite")
	old, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if _, err := old.Exec(schema + `
INSERT INTO feeds(url) VALUES ('https://old.invalid/rss'), ('https://empty.invalid/rss');
INSERT INTO articles(feed_id,item_key,title,url,content,is_read,starred) VALUES
 (1,'unread','Unread','','keep this body',0,1), (1,'read','Read','','another body',1,0);
INSERT INTO changes(seq,kind,entity_id,op) VALUES (12,'feed',3,'delete');
CREATE TRIGGER articles_unread_insert AFTER INSERT ON articles BEGIN SELECT 1; END;
`); err != nil {
		t.Fatal(err)
	}
	// A failure after ALTER and backfill must leave the v1 file usable and retryable.
	if db, err := openDB(path); err == nil {
		db.Close()
		t.Fatal("expected the conflicting trigger to fail migration")
	}
	var version int
	if err := old.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil || version != 1 {
		t.Fatalf("failed migration advanced schema version: %d, %v", version, err)
	}
	if _, err := old.Exec(`DROP TRIGGER articles_unread_insert`); err != nil {
		t.Fatal(err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}

	db := dbForTest(t, path) // succeeds only if the earlier ALTER was rolled back
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil || version != 4 {
		t.Fatalf("v4 not recorded: %d, %v", version, err)
	}
	if snap, err := bootstrap(ctx, db, 0); err != nil || snap.Cursor != 12 || len(snap.Feeds) != 2 ||
		len(snap.Articles) != 0 || len(snap.UnreadCounts) != 1 || snap.UnreadCounts[1] != 1 {
		t.Fatalf("backfill must not grow the change log or load history: %+v, %v", snap, err)
	}
	if detail, err := getArticle(ctx, db, 1); err != nil || detail.Read || !detail.Starred || detail.Content != "keep this body" {
		t.Fatalf("migration changed old flags/body: %+v, %v", detail, err)
	}
	if _, err := db.Exec(`DELETE FROM articles WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db = dbForTest(t, path)
	if page, err := changes(ctx, db, 12, 10); err != nil || page.Cursor != 12 || len(page.Changes) != 0 ||
		page.UnreadCounts == nil || len(page.UnreadCounts) != 0 {
		t.Fatalf("direct delete must decrement the persisted count; idle page should contain an empty map: %+v, %v", page, err)
	}
}
