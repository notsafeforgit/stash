package sqlite

import (
	"context"
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"github.com/jmoiron/sqlx"

	"github.com/stashapp/stash/pkg/fsutil"
	"github.com/stashapp/stash/pkg/logger"
)

const (
	maxWriteConnections = 1
	// Number of database read connections to use
	// The same value is used for both the maximum and idle limit,
	// to prevent opening connections on the fly which has a notieable performance penalty.
	// Fewer connections use less memory, more connections increase performance,
	// but have diminishing returns.
	// 10 was found to be a good tradeoff.
	maxReadConnections = 10
	// Idle connection timeout, in seconds
	// Closes a connection after a period of inactivity, which saves on memory and
	// causes the sqlite -wal and -shm files to be automatically deleted.
	dbConnTimeout = 30 * time.Second

	// environment variable to set the cache size
	cacheSizeEnv = "STASH_SQLITE_CACHE_SIZE"
)

var appSchemaVersion = NativeSchemaBaseline + 148

//go:embed migrations/*.sql
var migrationsBox embed.FS

var (
	// ErrDatabaseNotInitialized indicates that the database is not
	// initialized, usually due to an incomplete configuration.
	ErrDatabaseNotInitialized = errors.New("database not initialized")
)

// ErrMigrationNeeded indicates that a database migration is needed
// before the database can be initialized
type MigrationNeededError struct {
	CurrentSchemaVersion      uint
	RequiredSchemaVersion     uint
	CurrentForkSchemaVersion  uint
	RequiredForkSchemaVersion uint
}

func (e *MigrationNeededError) Error() string {
	if e.CurrentSchemaVersion == e.RequiredSchemaVersion && e.CurrentForkSchemaVersion != e.RequiredForkSchemaVersion {
		return fmt.Sprintf("fork database schema version %d does not match required fork schema version %d", e.CurrentForkSchemaVersion, e.RequiredForkSchemaVersion)
	}
	return fmt.Sprintf("database schema version %d does not match required schema version %d", e.CurrentSchemaVersion, e.RequiredSchemaVersion)
}

type MismatchedSchemaVersionError struct {
	CurrentSchemaVersion  uint
	RequiredSchemaVersion uint
}

func (e *MismatchedSchemaVersionError) Error() string {
	return fmt.Sprintf("schema version %d is incompatible with required schema version %d", e.CurrentSchemaVersion, e.RequiredSchemaVersion)
}

type storeRepository struct {
	Blobs          *BlobStore
	File           *FileStore
	Folder         *FolderStore
	Image          *ImageStore
	Gallery        *GalleryStore
	GalleryChapter *GalleryChapterStore
	Scene          *SceneStore
	SceneMarker    *SceneMarkerStore
	Performer      *PerformerStore
	SavedFilter    *SavedFilterStore
	Studio         *StudioStore
	Tag            *TagStore
	Group          *GroupStore
}

type Database struct {
	*storeRepository

	readDB  *sqlx.DB
	writeDB *sqlx.DB
	dbPath  string
	reads   *readAcceleration

	schemaVersion           uint
	forkSchemaVersion       uint
	legacyForkSchemaVersion uint

	lockChan chan struct{}
}

func NewDatabase() *Database {
	fileStore := NewFileStore()
	folderStore := NewFolderStore()
	galleryStore := NewGalleryStore(fileStore, folderStore)
	blobStore := NewBlobStore(BlobStoreOptions{})
	performerStore := NewPerformerStore(blobStore)
	studioStore := NewStudioStore(blobStore)
	tagStore := NewTagStore(blobStore)

	r := &storeRepository{}
	*r = storeRepository{
		Blobs:          blobStore,
		File:           fileStore,
		Folder:         folderStore,
		Scene:          NewSceneStore(r, blobStore),
		SceneMarker:    NewSceneMarkerStore(r),
		Image:          NewImageStore(r),
		Gallery:        galleryStore,
		GalleryChapter: NewGalleryChapterStore(),
		Performer:      performerStore,
		Studio:         studioStore,
		Tag:            tagStore,
		Group:          NewGroupStore(blobStore),
		SavedFilter:    NewSavedFilterStore(),
	}

	ret := &Database{
		storeRepository: r,
		lockChan:        make(chan struct{}, 1),
	}

	return ret
}

func (db *Database) SetBlobStoreOptions(options BlobStoreOptions) {
	*db.Blobs = *NewBlobStore(options)
}

// Ready returns an error if the database is not ready to begin transactions.
func (db *Database) Ready() error {
	if db.readDB == nil || db.writeDB == nil {
		return ErrDatabaseNotInitialized
	}

	return nil
}

// Open initializes the database. If the database is new, then it
// installs the native baseline and runs subsequent native migrations. Otherwise,
// necessary migrations must be run separately using RunAllMigrations.
func (db *Database) Open(dbPath string) error {
	db.lock()
	defer db.unlock()

	db.dbPath = dbPath

	databaseSchemaVersion, forkSchemaVersion, isNew, err := db.getSchemaVersions()
	if err != nil {
		return fmt.Errorf("getting database schema versions: %w", err)
	}

	db.legacyForkSchemaVersion = 0
	if upstreamVersion, legacyForkVersion, isLegacy, err := legacyForkSchemaState(databaseSchemaVersion); err != nil {
		return err
	} else if isLegacy {
		db.legacyForkSchemaVersion = databaseSchemaVersion
		databaseSchemaVersion = upstreamVersion
		forkSchemaVersion = legacyForkVersion
	}

	db.schemaVersion = databaseSchemaVersion
	db.forkSchemaVersion = forkSchemaVersion

	if isNew {
		// Finish migrations after the baseline (or resume the historical empty
		// driver's ledger through its original migration chain).
		if err := db.RunAllMigrations(); err != nil {
			return fmt.Errorf("error running initial schema migrations: %w", err)
		}
	} else {
		requiredSchemaVersion := GetRequiredSchemaVersion()

		if databaseSchemaVersion > requiredSchemaVersion {
			return &MismatchedSchemaVersionError{
				CurrentSchemaVersion:  databaseSchemaVersion,
				RequiredSchemaVersion: requiredSchemaVersion,
			}
		}

		// if migration is needed, then don't open the connection
		if db.NeedsMigration() {
			return &MigrationNeededError{
				CurrentSchemaVersion:      databaseSchemaVersion,
				RequiredSchemaVersion:     requiredSchemaVersion,
				CurrentForkSchemaVersion:  db.forkSchemaVersion,
				RequiredForkSchemaVersion: db.RequiredForkSchemaVersion(),
			}
		}
	}

	if err := db.initialise(); err != nil {
		return err
	}

	if isNew {
		// optimize database after migration
		err = db.Optimise(context.Background())
		if err != nil {
			logger.Warnf("error while performing post-migration optimisation: %v", err)
		}
	}

	return nil
}

// lock locks the database for writing. This method will block until the lock is acquired.
func (db *Database) lock() {
	db.lockChan <- struct{}{}
}

// unlock unlocks the database
func (db *Database) unlock() {
	// will block the caller if the lock is not held, so check first
	select {
	case <-db.lockChan:
		return
	default:
		panic("database is not locked")
	}
}

func (db *Database) Close() error {
	db.lock()
	defer db.unlock()
	if db.reads != nil {
		db.reads.close()
		db.reads = nil
	}

	if db.readDB != nil {
		if err := db.readDB.Close(); err != nil {
			return err
		}

		db.readDB = nil
	}
	if db.writeDB != nil {
		if err := db.writeDB.Close(); err != nil {
			return err
		}

		db.writeDB = nil
	}

	return nil
}

func (db *Database) open(disableForeignKeys bool, writable bool) (*sqlx.DB, error) {
	abs, err := filepath.Abs(db.dbPath)
	if err != nil {
		return nil, err
	}
	// https://github.com/mattn/go-sqlite3
	// 5s timeout is the default.
	synchronous := "NORMAL"
	if writable {
		// Deletion commit markers must survive power loss before filesystem
		// cleanup runs. SQLite cannot change synchronous inside a transaction.
		synchronous = "FULL"
	}
	query := url.Values{"_journal": {"WAL"}, "_sync": {synchronous}, "_busy_timeout": {"5000"}}
	if !disableForeignKeys {
		query.Set("_fk", "true")
	}

	if writable {
		query.Set("_txlock", "immediate")
	} else {
		query.Set("mode", "ro")
	}

	// #5155 - set the cache size if the environment variable is set
	// default is -2000 which is 2MB
	if cacheSize := os.Getenv(cacheSizeEnv); cacheSize != "" {
		query.Set("_cache_size", cacheSize)
	}

	// Paths are literal filenames, including '#' and percent-encoded-looking
	// text. Use the same encoding as the pre-write lineage validator so both
	// connections address the database that was actually checked.
	uri := url.URL{Scheme: "file", Path: filepath.ToSlash(abs), RawQuery: query.Encode()}
	conn, err := sqlx.Open(sqlite3Driver, uri.String())
	if err != nil {
		return nil, fmt.Errorf("db.Open(): %w", err)
	}

	return conn, nil
}

func (db *Database) initialise() error {
	if err := db.openReadDB(); err != nil {
		return fmt.Errorf("opening read database: %w", err)
	}
	if err := db.openWriteDB(); err != nil {
		return fmt.Errorf("opening write database: %w", err)
	}
	var err error
	db.reads, err = newReadAcceleration(db.readDB, db.dbPath)
	if err != nil {
		logger.Warnf("Read cache unavailable; using database queries: %v", err)
	}
	if err := db.RecoverFileDeletions(); err != nil {
		logger.Warnf("File deletion recovery remains pending: %v", err)
	}
	if err := db.RecoverFileMoves(); err != nil {
		logger.Warnf("File move recovery remains pending: %v", err)
	}

	return nil
}

func (db *Database) openReadDB() error {
	const (
		disableForeignKeys = false
		writable           = false
	)
	var err error
	db.readDB, err = db.open(disableForeignKeys, writable)
	db.readDB.SetMaxOpenConns(maxReadConnections)
	db.readDB.SetMaxIdleConns(maxReadConnections)
	db.readDB.SetConnMaxIdleTime(dbConnTimeout)
	return err
}

func (db *Database) openWriteDB() error {
	const (
		disableForeignKeys = false
		writable           = true
	)
	var err error
	db.writeDB, err = db.open(disableForeignKeys, writable)
	db.writeDB.SetMaxOpenConns(maxWriteConnections)
	db.writeDB.SetMaxIdleConns(maxWriteConnections)
	db.writeDB.SetConnMaxIdleTime(dbConnTimeout)
	return err
}

func (db *Database) Remove() error {
	databasePath := db.dbPath
	err := db.Close()

	if err != nil {
		return fmt.Errorf("error closing database: %w", err)
	}

	err = os.Remove(databasePath)
	if err != nil {
		return fmt.Errorf("error removing database: %w", err)
	}

	// remove the -shm, -wal files ( if they exist )
	walFiles := []string{databasePath + "-shm", databasePath + "-wal", databasePath + ".search.sqlite", databasePath + ".search.sqlite-shm", databasePath + ".search.sqlite-wal"}
	for _, wf := range walFiles {
		if exists, _ := fsutil.FileExists(wf); exists {
			err = os.Remove(wf)
			if err != nil {
				return fmt.Errorf("error removing database: %w", err)
			}
		}
	}

	return nil
}

func (db *Database) Reset() error {
	databasePath := db.dbPath
	if err := db.Remove(); err != nil {
		return err
	}

	if err := db.Open(databasePath); err != nil {
		return fmt.Errorf("[reset DB] unable to initialize: %w", err)
	}

	return nil
}

// Backup copies a consistent database snapshot through a separate read-only
// connection. Holding the application's only write connection for the copy
// would block edits and worker lease renewals for the entire backup.
func (db *Database) Backup(backupPath string) (err error) {
	thisDB, err := db.open(false, false)
	if err != nil {
		return fmt.Errorf("open database %s failed: %w", db.dbPath, err)
	}
	defer thisDB.Close()

	// Build on the destination filesystem: staging beside the live database
	// consumes another database's worth of system-disk space and requires a
	// second full copy when the backup directory is on a different disk.
	if _, err := os.Lstat(backupPath); !errors.Is(err, os.ErrNotExist) {
		if err == nil {
			err = os.ErrExist
		}
		return fmt.Errorf("backup destination unavailable: %w", err)
	}
	backupDir := filepath.Dir(backupPath)
	staged, err := os.CreateTemp(backupDir, ".stash-backup-*.sqlite")
	if err != nil {
		return fmt.Errorf("create backup staging file: %w", err)
	}
	vacuumOut := staged.Name()
	defer os.Remove(vacuumOut)
	if err := staged.Close(); err != nil {
		return fmt.Errorf("close backup staging file: %w", err)
	}

	logger.Infof("Backing up database into: %s", vacuumOut)
	_, err = thisDB.Exec("VACUUM INTO ?", vacuumOut)
	if err != nil {
		return fmt.Errorf("vacuum failed: %w", err)
	}

	// Only expose a complete, flushed snapshot under its final name. A failed
	// or interrupted copy must not look like a completed backup to consumers.
	staged, err = os.OpenFile(vacuumOut, os.O_RDWR, 0)
	if err != nil {
		return fmt.Errorf("open completed backup: %w", err)
	}
	syncErr := staged.Sync()
	if err := errors.Join(syncErr, staged.Close()); err != nil {
		return fmt.Errorf("flush completed backup: %w", err)
	}
	if err := fsutil.RenameNoReplace(vacuumOut, backupPath); err != nil {
		return fmt.Errorf("publish completed backup: %w", err)
	}
	if err := fsutil.SyncDir(backupDir); err != nil {
		return fmt.Errorf("flush backup directory: %w", err)
	}

	return nil
}

func (db *Database) Anonymise(outPath string) error {
	anon, err := NewAnonymiser(db, outPath)

	if err != nil {
		return err
	}

	return anon.Anonymise(context.Background())
}

func (db *Database) RestoreFromBackup(backupPath string) error {
	logger.Infof("Restoring backup database %s into %s", backupPath, db.dbPath)
	return os.Rename(backupPath, db.dbPath)
}

func (db *Database) AppSchemaVersion() uint {
	return appSchemaVersion
}

func (db *Database) ForkSchemaVersion() uint {
	return db.forkSchemaVersion
}

func (db *Database) RequiredForkSchemaVersion() uint {
	return 0 // native releases have a single primary migration sequence
}

func (db *Database) DatabasePath() string {
	return db.dbPath
}

func (db *Database) DatabaseBackupPath(backupDirectoryPath string) string {
	fn := fmt.Sprintf("%s.%d.%s", filepath.Base(db.dbPath), db.schemaVersion, time.Now().Format("20060102_150405"))

	if backupDirectoryPath != "" {
		return filepath.Join(backupDirectoryPath, fn)
	}

	return fn
}

func (db *Database) AnonymousDatabasePath(backupDirectoryPath string) string {
	fn := fmt.Sprintf("%s.anonymous.%d.%s", filepath.Base(db.dbPath), db.schemaVersion, time.Now().Format("20060102_150405"))

	if backupDirectoryPath != "" {
		return filepath.Join(backupDirectoryPath, fn)
	}

	return fn
}

func (db *Database) Version() uint {
	return db.schemaVersion
}

func (db *Database) Optimise(ctx context.Context) error {
	logger.Info("Optimising database")

	err := db.Analyze(ctx)
	if err != nil {
		return fmt.Errorf("performing optimization: %w", err)
	}

	err = db.Vacuum(ctx)
	if err != nil {
		return fmt.Errorf("performing vacuum: %w", err)
	}

	return nil
}

// Vacuum runs a VACUUM on the database, rebuilding the database file into a
// minimal amount of disk space and enabling incremental auto_vacuum so future
// retention pruning can reclaim freed pages without another full VACUUM.
func (db *Database) Vacuum(ctx context.Context) error {
	if _, err := db.writeDB.ExecContext(ctx, "PRAGMA auto_vacuum = INCREMENTAL"); err != nil {
		return err
	}
	_, err := db.writeDB.ExecContext(ctx, "VACUUM")
	return err
}

// Analyze runs an ANALYZE on the database to improve query performance.
func (db *Database) Analyze(ctx context.Context) error {
	return analyze(ctx, db.writeDB)
}

// analyze runs an ANALYZE on the database to improve query performance.
func analyze(ctx context.Context, db *sqlx.DB) error {
	_, err := db.ExecContext(ctx, "ANALYZE")
	return err
}

// flushWAL flushes the Write-Ahead Log (WAL) to the main database file.
// It also truncates the WAL file to 0 bytes.
func flushWAL(ctx context.Context, db *sqlx.DB) error {
	_, err := db.ExecContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)")
	return err
}

func (db *Database) ExecSQL(ctx context.Context, query string, args []interface{}) (*int64, *int64, error) {
	wrapper := dbWrapperType{}

	result, err := wrapper.Exec(ctx, query, args...)
	if err != nil {
		return nil, nil, err
	}

	var rowsAffected *int64
	ra, err := result.RowsAffected()
	if err == nil {
		rowsAffected = &ra
	}

	var lastInsertId *int64
	li, err := result.LastInsertId()
	if err == nil {
		lastInsertId = &li
	}

	return rowsAffected, lastInsertId, nil
}

func (db *Database) QuerySQL(ctx context.Context, query string, args []interface{}) ([]string, [][]interface{}, error) {
	wrapper := dbWrapperType{}

	rows, err := wrapper.QueryxContext(ctx, query, args...)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, nil, err
	}
	defer rows.Close()

	cols, err := rows.Columns()
	if err != nil {
		return nil, nil, err
	}

	var ret [][]interface{}

	for rows.Next() {
		row, err := rows.SliceScan()
		if err != nil {
			return nil, nil, err
		}
		ret = append(ret, row)
	}

	if err := rows.Err(); err != nil {
		return nil, nil, err
	}

	return cols, ret, nil
}
