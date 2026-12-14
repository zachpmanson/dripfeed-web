package main

import (
	"context"
	"crypto/cipher"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"

	_ "modernc.org/sqlite"
)

const catalogLimit = 128

var errNotFound = errors.New("not found")

type conflict string

func (e conflict) Error() string { return string(e) }

type folder struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}

type feed struct {
	ID              int64  `json:"id"`
	FolderID        *int64 `json:"folder_id"`
	URL             string `json:"url"`
	Title           string `json:"title"`
	SourceTitle     string `json:"source_title"`
	LastChecked     *int64 `json:"last_checked"`
	LastSuccess     *int64 `json:"last_success"`
	PollError       string `json:"poll_error"`
	FullTextEnabled bool   `json:"full_text_enabled"`
	IconRevision    int64  `json:"icon_revision,omitempty"`
}

type article struct {
	ID             int64  `json:"id"`
	FeedID         int64  `json:"feed_id"`
	Title          string `json:"title"`
	URL            string `json:"url"`
	Published      *int64 `json:"published"`
	Read           bool   `json:"read"`
	Starred        bool   `json:"starred"`
	Bookmark       *int   `json:"bookmark,omitempty"`
	ReaderBookmark *int   `json:"reader_bookmark,omitempty"`
	Excerpt        string `json:"excerpt,omitempty"`
	Author         string `json:"author,omitempty"`
	HasThumbnail   bool   `json:"has_thumbnail,omitempty"`
}

type articleDetail struct {
	article
	Content     string `json:"content"`
	ContentBase string `json:"content_base,omitempty"`
	Attachment  string `json:"attachment_url,omitempty"`
}

type change struct {
	Seq    int64           `json:"seq"`
	Kind   string          `json:"kind"`
	ID     int64           `json:"id"`
	Op     string          `json:"op"`
	Record json.RawMessage `json:"record,omitempty"`
}

type feedRead struct {
	ID           int64 `json:"id"`
	MaxArticleID int64 `json:"max_article_id"`
}

type snapshot struct {
	Cursor       int64           `json:"cursor"`
	Folders      []folder        `json:"folders"`
	Feeds        []feed          `json:"feeds"`
	Articles     []article       `json:"articles"`
	UnreadCounts map[int64]int64 `json:"unread_counts"`
}

const schema = `
CREATE TABLE folders (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 name TEXT NOT NULL
);
CREATE TABLE feeds (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 folder_id INTEGER REFERENCES folders(id) ON DELETE RESTRICT,
 url TEXT NOT NULL UNIQUE,
 title TEXT NOT NULL DEFAULT '',
 source_title TEXT NOT NULL DEFAULT '',
 last_checked INTEGER,
 last_success INTEGER,
 poll_error TEXT NOT NULL DEFAULT '',
 next_poll INTEGER NOT NULL DEFAULT 0,
 failures INTEGER NOT NULL DEFAULT 0,
 etag TEXT NOT NULL DEFAULT '',
 last_modified TEXT NOT NULL DEFAULT ''
);
CREATE INDEX feeds_folder ON feeds(folder_id);
CREATE INDEX feeds_due ON feeds(next_poll, id);
CREATE TABLE articles (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
 item_key TEXT NOT NULL,
 title TEXT NOT NULL,
 url TEXT NOT NULL,
 published INTEGER,
 content TEXT NOT NULL,
 is_read INTEGER NOT NULL DEFAULT 0,
 starred INTEGER NOT NULL DEFAULT 0,
 UNIQUE(feed_id, item_key)
);
CREATE INDEX articles_feed ON articles(feed_id, id);
CREATE INDEX articles_read ON articles(is_read, id);
CREATE INDEX articles_starred ON articles(starred, id);
CREATE TABLE changes (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 kind TEXT NOT NULL,
 entity_id INTEGER NOT NULL,
 op TEXT NOT NULL,
 record BLOB
);
PRAGMA user_version = 1;
`

// Apply once, in the same transaction as the schema version update. Article
// ownership is immutable; polling only inserts, and readers only update flags.
const unreadTotalsMigration = `
ALTER TABLE feeds ADD COLUMN unread_count INTEGER NOT NULL DEFAULT 0 CHECK (unread_count >= 0);
UPDATE feeds SET unread_count = totals.unread
FROM (SELECT feed_id, count(*) AS unread FROM articles WHERE is_read = 0 GROUP BY feed_id) AS totals
WHERE feeds.id = totals.feed_id;
CREATE TRIGGER articles_unread_insert AFTER INSERT ON articles WHEN NEW.is_read = 0 BEGIN
 UPDATE feeds SET unread_count = unread_count + 1 WHERE id = NEW.feed_id;
END;
CREATE TRIGGER articles_unread_update AFTER UPDATE OF is_read ON articles
WHEN (OLD.is_read = 0) != (NEW.is_read = 0) BEGIN
 UPDATE feeds SET unread_count = unread_count + CASE WHEN NEW.is_read = 0 THEN 1 ELSE -1 END WHERE id = NEW.feed_id;
END;
CREATE TRIGGER articles_unread_delete AFTER DELETE ON articles WHEN OLD.is_read = 0 BEGIN
 UPDATE feeds SET unread_count = unread_count - 1 WHERE id = OLD.feed_id;
END;
PRAGMA user_version = 2;
`

const fulltextMigration = `
ALTER TABLE feeds ADD COLUMN full_text_enabled INTEGER NOT NULL DEFAULT 0 CHECK (full_text_enabled IN (0, 1));
CREATE TABLE article_fulltext (
 article_id INTEGER PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
 html TEXT NOT NULL CHECK (length(CAST(html AS BLOB)) BETWEEN 1 AND 65536),
 base_url TEXT NOT NULL CHECK (length(CAST(base_url AS BLOB)) BETWEEN 1 AND 2048)
);
PRAGMA user_version = 3;
`

const feedAuthMigration = `
CREATE TABLE feed_credentials (
 feed_id INTEGER PRIMARY KEY REFERENCES feeds(id) ON DELETE CASCADE,
 sealed BLOB NOT NULL
);
PRAGMA user_version = 4;
`

const mediaMigration = `
ALTER TABLE feeds ADD COLUMN icon_url TEXT NOT NULL DEFAULT '';
ALTER TABLE feeds ADD COLUMN icon_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE articles ADD COLUMN content_base TEXT NOT NULL DEFAULT '';
ALTER TABLE articles ADD COLUMN image_url TEXT NOT NULL DEFAULT '';
ALTER TABLE articles ADD COLUMN attachment_url TEXT NOT NULL DEFAULT '';
-- Let the next scheduled poll parse media declarations even on unchanged feeds.
UPDATE feeds SET etag='', last_modified='';
PRAGMA user_version = 5;
`

// Defaults leave historical rows and their change records untouched. Bounds
// are enforced at ingestion, so ALTER TABLE does not validate the archive.
const articlePreviewMigration = `
ALTER TABLE articles ADD COLUMN excerpt TEXT NOT NULL DEFAULT '';
ALTER TABLE articles ADD COLUMN author TEXT NOT NULL DEFAULT '';
PRAGMA user_version = 6;
`

const bookmarkMigration = `
ALTER TABLE articles ADD COLUMN bookmark INTEGER CHECK (bookmark IS NULL OR (typeof(bookmark) = 'integer' AND bookmark BETWEEN 0 AND 100));
ALTER TABLE articles ADD COLUMN reader_bookmark INTEGER CHECK (reader_bookmark IS NULL OR (typeof(reader_bookmark) = 'integer' AND reader_bookmark BETWEEN 0 AND 100));
CREATE INDEX articles_bookmarked ON articles(id) WHERE bookmark IS NOT NULL OR reader_bookmark IS NOT NULL;
PRAGMA user_version = 7;
`

func openDB(path string) (*sql.DB, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := file.Close(); err != nil {
		return nil, err
	}
	dsn := url.URL{Scheme: "file", Path: path, RawQuery: "_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)"}
	db, err := sql.Open("sqlite", dsn.String())
	if err != nil {
		return nil, err
	}
	// Serialize transactions within the single process; never hold a connection while fetching.
	db.SetMaxOpenConns(1)
	err = transact(context.Background(), db, func(tx *sql.Tx) error {
		var version int
		if err := tx.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
			return err
		}
		switch version {
		case 0:
			if _, err := tx.Exec(schema); err != nil {
				return err
			}
			fallthrough
		case 1:
			if _, err := tx.Exec(unreadTotalsMigration); err != nil {
				return err
			}
			fallthrough
		case 2:
			if _, err := tx.Exec(fulltextMigration); err != nil {
				return err
			}
			fallthrough
		case 3:
			if _, err := tx.Exec(feedAuthMigration); err != nil {
				return err
			}
			fallthrough
		case 4:
			if _, err := tx.Exec(mediaMigration); err != nil {
				return err
			}
			fallthrough
		case 5:
			if _, err := tx.Exec(articlePreviewMigration); err != nil {
				return err
			}
			fallthrough
		case 6:
			_, err := tx.Exec(bookmarkMigration)
			return err
		case 7:
			return nil
		default:
			return fmt.Errorf("unsupported database version %d", version)
		}
	})
	if err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

func transact(ctx context.Context, db *sql.DB, run func(*sql.Tx) error) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := run(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func logChange(ctx context.Context, tx *sql.Tx, kind string, id int64, value any) error {
	op := "delete"
	var record []byte
	if value != nil {
		op = "upsert"
		var err error
		record, err = json.Marshal(value)
		if err != nil {
			return err
		}
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO changes(kind,entity_id,op,record) VALUES(?,?,?,?)`, kind, id, op, record)
	return err
}

func (f folder) log(ctx context.Context, tx *sql.Tx) error {
	return logChange(ctx, tx, "folder", f.ID, f)
}

func (f feed) log(ctx context.Context, tx *sql.Tx) error {
	return logChange(ctx, tx, "feed", f.ID, f)
}

func (a article) log(ctx context.Context, tx *sql.Tx) error {
	return logChange(ctx, tx, "article", a.ID, a)
}

type scanner interface{ Scan(...any) error }

type queries interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func collect[T any](ctx context.Context, db queries, query string, scan func(scanner) (T, error), args ...any) ([]T, error) {
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]T, 0)
	for rows.Next() {
		value, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, value)
	}
	return out, rows.Err()
}

func found(err error) error {
	if errors.Is(err, sql.ErrNoRows) {
		return errNotFound
	}
	return err
}

func scanFolder(row scanner) (f folder, err error) {
	err = found(row.Scan(&f.ID, &f.Name))
	return
}

const feedCols = `id,folder_id,url,title,source_title,last_checked,last_success,poll_error,full_text_enabled,CASE WHEN icon_url='' THEN 0 ELSE icon_revision END`

func scanFeed(row scanner) (f feed, err error) {
	err = found(row.Scan(&f.ID, &f.FolderID, &f.URL, &f.Title, &f.SourceTitle, &f.LastChecked, &f.LastSuccess, &f.PollError, &f.FullTextEnabled, &f.IconRevision))
	return
}

func getFeed(ctx context.Context, db queries, id int64) (feed, error) {
	return scanFeed(db.QueryRowContext(ctx, `SELECT `+feedCols+` FROM feeds WHERE id=?`, id))
}

const articleCols = `a.id,a.feed_id,a.title,a.url,a.published,a.is_read,a.starred,a.bookmark,a.reader_bookmark,a.excerpt,a.author,a.image_url<>''`
const articleReturning = `id,feed_id,title,url,published,is_read,starred,bookmark,reader_bookmark,excerpt,author,image_url<>''`

func (a *article) scanFields() []any {
	return []any{&a.ID, &a.FeedID, &a.Title, &a.URL, &a.Published, &a.Read, &a.Starred, &a.Bookmark, &a.ReaderBookmark, &a.Excerpt, &a.Author, &a.HasThumbnail}
}

func scanArticle(row scanner) (a article, err error) {
	err = found(row.Scan(a.scanFields()...))
	return
}

func getArticle(ctx context.Context, db queries, id int64) (a articleDetail, err error) {
	err = found(db.QueryRowContext(ctx, `SELECT `+articleCols+`,a.content,a.content_base,a.attachment_url FROM articles a WHERE a.id=?`, id).
		Scan(append(a.scanFields(), &a.Content, &a.ContentBase, &a.Attachment)...))
	return
}

func listFolders(ctx context.Context, db queries) ([]folder, error) {
	return collect(ctx, db, `SELECT id,name FROM folders ORDER BY id`, scanFolder)
}

func listFeeds(ctx context.Context, db queries) ([]feed, error) {
	return collect(ctx, db, `SELECT `+feedCols+` FROM feeds ORDER BY id`, scanFeed)
}

func saveFolder(ctx context.Context, db *sql.DB, f folder) (folder, error) {
	err := transact(ctx, db, func(tx *sql.Tx) (err error) {
		if f.ID == 0 {
			var count int
			if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM folders`).Scan(&count); err != nil {
				return err
			}
			if count >= catalogLimit {
				return conflict("folder limit reached")
			}
			err = tx.QueryRowContext(ctx, `INSERT INTO folders(name) VALUES(?) RETURNING id`, f.Name).Scan(&f.ID)
		} else {
			err = found(tx.QueryRowContext(ctx, `UPDATE folders SET name=? WHERE id=? RETURNING id`, f.Name, f.ID).Scan(&f.ID))
		}
		if err != nil {
			return err
		}
		return f.log(ctx, tx)
	})
	return f, err
}

func deleteFolder(ctx context.Context, db *sql.DB, id int64) error {
	return transact(ctx, db, func(tx *sql.Tx) error {
		var hasFeeds bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM feeds WHERE folder_id=?)`, id).Scan(&hasFeeds); err != nil {
			return err
		}
		if hasFeeds {
			return conflict("move or delete the folder's feeds first")
		}
		if err := found(tx.QueryRowContext(ctx, `DELETE FROM folders WHERE id=? RETURNING id`, id).Scan(&id)); err != nil {
			return err
		}
		return logChange(ctx, tx, "folder", id, nil)
	})
}

type feedEdit struct {
	URL             string
	Title           *string
	FolderID        *int64
	SetFolder       bool
	FullTextEnabled *bool
	// Create only.
	credentials *feedCredentials
	feedKey     cipher.AEAD
}

func verifyFeedKey(ctx context.Context, tx *sql.Tx, key cipher.AEAD) error {
	if key == nil {
		return errFeedKeyUnavailable
	}
	rows, err := tx.QueryContext(ctx, `SELECT f.id,f.url,c.sealed FROM feed_credentials c JOIN feeds f ON f.id=c.feed_id`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var url string
		var sealed []byte
		if err := rows.Scan(&id, &url, &sealed); err != nil {
			return err
		}
		if _, err := openFeedCredentials(key, id, url, sealed); err != nil {
			return errFeedKeyUnavailable
		}
	}
	return rows.Err()
}

func insertFeedCredentials(ctx context.Context, tx *sql.Tx, f feed, credentials feedCredentials, key cipher.AEAD) error {
	sealed := credentials.seal(key, f.ID, f.URL)
	_, err := tx.ExecContext(ctx, `INSERT INTO feed_credentials(feed_id,sealed) VALUES(?,?)`, f.ID, sealed)
	return err
}

func saveFeed(ctx context.Context, db *sql.DB, id int64, edit feedEdit) (f feed, err error) {
	err = transact(ctx, db, func(tx *sql.Tx) error {
		protectedCreate := id == 0 && edit.credentials != nil
		if protectedCreate {
			// Verify the bounded catalog in the same transaction as the write;
			// never mix keys, and don't gate public operations on the key.
			if err := verifyFeedKey(ctx, tx, edit.feedKey); err != nil {
				return err
			}
		}
		if edit.FolderID != nil {
			var exists bool
			if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM folders WHERE id=?)`, edit.FolderID).Scan(&exists); err != nil {
				return err
			}
			if !exists {
				return conflict("folder does not exist")
			}
		}
		if id == 0 {
			var count int
			if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM feeds`).Scan(&count); err != nil {
				return err
			}
			if count >= catalogLimit {
				return conflict("feed limit reached")
			}
			f, err = scanFeed(tx.QueryRowContext(ctx, `INSERT INTO feeds(url,title,folder_id,full_text_enabled) VALUES(?,coalesce(?,''),?,coalesce(?,0))
ON CONFLICT(url) DO NOTHING RETURNING `+feedCols, edit.URL, edit.Title, edit.FolderID, edit.FullTextEnabled))
			if errors.Is(err, errNotFound) {
				return conflict("feed URL already subscribed")
			}
		} else {
			f, err = scanFeed(tx.QueryRowContext(ctx, `UPDATE feeds SET title=coalesce(?,title), folder_id=CASE WHEN ? THEN ? ELSE folder_id END,
full_text_enabled=coalesce(?,full_text_enabled) WHERE id=? RETURNING `+feedCols, edit.Title, edit.SetFolder, edit.FolderID, edit.FullTextEnabled, id))
		}
		if err != nil {
			return err
		}
		if protectedCreate {
			if err := insertFeedCredentials(ctx, tx, f, *edit.credentials, edit.feedKey); err != nil {
				return err
			}
		}
		return f.log(ctx, tx)
	})
	return
}

func deleteFeed(ctx context.Context, db *sql.DB, id int64) error {
	return transact(ctx, db, func(tx *sql.Tx) error {
		if err := found(tx.QueryRowContext(ctx, `DELETE FROM feeds WHERE id=? RETURNING id`, id).Scan(&id)); err != nil {
			return err
		}
		// The feed tombstone also invalidates all articles under that feed.
		return logChange(ctx, tx, "feed", id, nil)
	})
}

type articleEdit struct {
	Read, Starred            *bool
	Bookmark, ReaderBookmark *int
}

func updateArticle(ctx context.Context, db *sql.DB, id int64, edit articleEdit) (a article, err error) {
	err = transact(ctx, db, func(tx *sql.Tx) error {
		// IS NOT compares nullable positions without treating NULL and 0 alike.
		a, err = scanArticle(tx.QueryRowContext(ctx, `UPDATE articles SET
is_read=coalesce(?1,is_read), starred=coalesce(?2,starred), bookmark=coalesce(?3,bookmark), reader_bookmark=coalesce(?4,reader_bookmark)
WHERE id=?5 AND (is_read IS NOT coalesce(?1,is_read) OR starred IS NOT coalesce(?2,starred)
 OR bookmark IS NOT coalesce(?3,bookmark) OR reader_bookmark IS NOT coalesce(?4,reader_bookmark))
RETURNING `+articleReturning, edit.Read, edit.Starred, edit.Bookmark, edit.ReaderBookmark, id))
		if errors.Is(err, errNotFound) {
			// An unchanged row still returns its metadata; a missing ID stays 404.
			a, err = scanArticle(tx.QueryRowContext(ctx, `SELECT `+articleCols+` FROM articles a WHERE a.id=?`, id))
			return err
		}
		if err != nil {
			return err
		}
		return a.log(ctx, tx)
	})
	return
}

func markFeedRead(ctx context.Context, db *sql.DB, id int64) error {
	return transact(ctx, db, func(tx *sql.Tx) error {
		var unread int64
		if err := found(tx.QueryRowContext(ctx, `SELECT unread_count FROM feeds WHERE id=?`, id).Scan(&unread)); err != nil {
			return err
		}
		if unread == 0 {
			return nil
		}
		batch := feedRead{ID: id}
		// Bound replay to articles that existed at this point in the log.
		if err := tx.QueryRowContext(ctx, `SELECT max(id) FROM articles WHERE feed_id=?`, id).Scan(&batch.MaxArticleID); err != nil {
			return err
		}
		// Restrict the scan to this feed; the global read index can otherwise
		// scan unread articles from every subscription.
		if _, err := tx.ExecContext(ctx, `UPDATE articles INDEXED BY articles_feed SET is_read=1 WHERE feed_id=? AND is_read=0`, id); err != nil {
			return err
		}
		return logChange(ctx, tx, "feed_read", id, batch)
	})
}

func unreadCounts(ctx context.Context, tx *sql.Tx) (map[int64]int64, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id,unread_count FROM feeds WHERE unread_count>0`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	counts := make(map[int64]int64)
	for rows.Next() {
		var id, count int64
		if err := rows.Scan(&id, &count); err != nil {
			return nil, err
		}
		counts[id] = count
	}
	return counts, rows.Err()
}

type historyFilter struct {
	Before, FeedID, FolderID  int64
	Root                      bool
	Read, Starred, Bookmarked *bool
	Limit                     int
}

func history(ctx context.Context, db queries, f historyFilter) ([]article, error) {
	query := `SELECT ` + articleCols + ` FROM articles a`
	if f.FolderID != 0 || f.Root {
		query += ` JOIN feeds f ON f.id=a.feed_id`
	}
	query += ` WHERE 1=1`
	var args []any
	if f.Before != 0 {
		query += ` AND a.id<?`
		args = append(args, f.Before)
	}
	if f.FeedID != 0 {
		query += ` AND a.feed_id=?`
		args = append(args, f.FeedID)
	}
	if f.FolderID != 0 {
		query += ` AND f.folder_id=?`
		args = append(args, f.FolderID)
	} else if f.Root {
		query += ` AND f.folder_id IS NULL`
	}
	if f.Read != nil {
		query += ` AND a.is_read=?`
		args = append(args, *f.Read)
	}
	if f.Starred != nil {
		query += ` AND a.starred=?`
		args = append(args, *f.Starred)
	}
	if f.Bookmarked != nil {
		if *f.Bookmarked {
			query += ` AND (a.bookmark IS NOT NULL OR a.reader_bookmark IS NOT NULL)`
		} else {
			query += ` AND a.bookmark IS NULL AND a.reader_bookmark IS NULL`
		}
	}
	return collect(ctx, db, query+` ORDER BY a.id DESC LIMIT ?`, scanArticle, append(args, f.Limit)...)
}

func bootstrap(ctx context.Context, db *sql.DB, recent int) (s snapshot, err error) {
	err = transact(ctx, db, func(tx *sql.Tx) error {
		// Capture the high-water mark in the same snapshot as the returned records.
		if err := tx.QueryRowContext(ctx, `SELECT coalesce(max(seq),0) FROM changes`).Scan(&s.Cursor); err != nil {
			return err
		}
		if s.Folders, err = listFolders(ctx, tx); err != nil {
			return err
		}
		if s.Feeds, err = listFeeds(ctx, tx); err != nil {
			return err
		}
		s.Articles = make([]article, 0)
		for _, f := range s.Feeds {
			if recent == 0 {
				break
			}
			items, err := history(ctx, tx, historyFilter{FeedID: f.ID, Limit: recent})
			if err != nil {
				return err
			}
			s.Articles = append(s.Articles, items...)
		}
		s.UnreadCounts, err = unreadCounts(ctx, tx)
		return err
	})
	return
}

func changes(ctx context.Context, db *sql.DB, after int64, limit int) (p changePage, err error) {
	err = transact(ctx, db, func(tx *sql.Tx) error {
		var latest int64
		if err := tx.QueryRowContext(ctx, `SELECT coalesce(max(seq),0) FROM changes`).Scan(&latest); err != nil {
			return err
		}
		if after > latest {
			return conflict("cursor is ahead of the server; bootstrap again")
		}
		p.Changes, err = collect(ctx, tx, `SELECT seq,kind,entity_id,op,record FROM changes WHERE seq>? ORDER BY seq LIMIT ?`,
			func(row scanner) (c change, err error) {
				var record []byte
				err = row.Scan(&c.Seq, &c.Kind, &c.ID, &c.Op, &record)
				c.Record = record
				return
			}, after, limit+1)
		if err != nil {
			return err
		}
		p.HasMore = len(p.Changes) > limit
		if p.HasMore {
			p.Changes = p.Changes[:limit]
		} else {
			// Only a caught-up page and the totals describe the same snapshot.
			p.UnreadCounts, err = unreadCounts(ctx, tx)
			if err != nil {
				return err
			}
		}
		p.Cursor = after
		if n := len(p.Changes); n > 0 {
			p.Cursor = p.Changes[n-1].Seq
		}
		return nil
	})
	return
}
