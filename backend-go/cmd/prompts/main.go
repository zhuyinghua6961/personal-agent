package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"time"

	"github.com/redis/go-redis/v9"
	"personal-agent/backend-go/internal/prompts"
)

func run(args []string) error {
	if len(args) < 1 || len(args) > 2 || ((args[0] == "publish" || args[0] == "rollback") != (len(args) == 2)) {
		return fmt.Errorf("usage: prompts publish <directory> | current | history | rollback <version>")
	}
	options, err := redis.ParseURL(os.Getenv("REDIS_URL"))
	if err != nil {
		return fmt.Errorf("set a valid REDIS_URL")
	}
	client := redis.NewClient(options)
	defer client.Close()
	store := prompts.Store{Redis: client}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var result any
	switch args[0] {
	case "publish":
		version, changed, err := store.Publish(ctx, os.DirFS(args[1]))
		if err != nil {
			return err
		}
		result = map[string]any{"version": version, "changed": changed}
	case "rollback":
		changed, err := store.Rollback(ctx, args[1])
		if err != nil {
			return err
		}
		result = map[string]any{"version": args[1], "changed": changed}
	case "current":
		version, err := store.Current(ctx)
		if err != nil {
			return err
		}
		result = map[string]string{"version": version}
	case "history":
		result, err = store.History(ctx)
		if err != nil {
			return err
		}
	default:
		return fmt.Errorf("unknown prompts command %q", args[0])
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
