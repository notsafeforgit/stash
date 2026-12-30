// capture-cleanup is a one-time offline maintenance command for redundant post content. Stop Stash and retain a current database backup before use.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"time"

	"github.com/stashapp/stash/internal/manager/config"
	"github.com/stashapp/stash/pkg/sqlite"
)

func main() {
	path := flag.String("database", "", "existing native Stash database (Stash must be stopped)")
	apply := flag.Bool("apply", false, "apply the selected cleanup operation")
	postText := flag.Bool("discard-caption-history", false, "replace obsolete caption copies with saved post content and remove unreferenced revisions")
	pruneOps := flag.Bool("prune-operational-history", false, "prune completed operational history (downloads, receipts, ephemeral jobs) older than retention-days")
	retentionDays := flag.Int("retention-days", 30, "retention window in days for --prune-operational-history")
	vacuum := flag.Bool("vacuum", false, "enable incremental auto_vacuum and run VACUUM after cleanup")
	flag.Parse()
	if !*apply || *path == "" || *retentionDays < 1 {
		flag.Usage()
		os.Exit(2)
	}
	if err := run(*path, *postText, *pruneOps, *retentionDays, *vacuum); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(path string, postText, pruneOps bool, retentionDays int, vacuum bool) error {
	if _, err := os.Stat(path); err != nil {
		return err
	}
	config.InitializeEmpty()
	db := sqlite.NewDatabase()
	if err := db.Open(path); err != nil {
		var migration *sqlite.MigrationNeededError
		if !errors.As(err, &migration) {
			return err
		}
		if err := db.RunAllMigrations(); err != nil {
			return err
		}
		if err := db.ReInitialise(); err != nil {
			return err
		}
	}
	defer db.Close()
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()

	var output any
	if pruneOps {
		cutoff := time.Now().Add(-time.Duration(retentionDays) * 24 * time.Hour)
		res, err := db.PruneOperationalHistory(ctx, cutoff, func(phase string, n int64) {
			fmt.Fprintf(os.Stderr, "%s: %d\n", phase, n)
		})
		if err != nil {
			return err
		}
		output = res
	} else {
		cleanup := db.CompactCaptureContent
		if postText {
			cleanup = db.CompactPostText
		}
		result, err := cleanup(ctx, func(phase string, n int) { fmt.Fprintf(os.Stderr, "%s: %d\n", phase, n) })
		if err != nil {
			return err
		}
		output = result
	}
	if vacuum {
		fmt.Fprintln(os.Stderr, "running VACUUM (enabling incremental auto_vacuum)...")
		if err := db.Vacuum(ctx); err != nil {
			return err
		}
	}
	return json.NewEncoder(os.Stdout).Encode(output)
}
