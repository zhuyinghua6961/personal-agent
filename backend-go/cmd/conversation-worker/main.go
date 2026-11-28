package main

import (
	"context"
	"log"
	"os/signal"
	"syscall"

	"personal-agent/backend-go/internal/backend"
)

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	db, err := backend.OpenDB(ctx)
	if err != nil {
		return err
	}
	defer db.Close()
	return backend.RunConversationWorker(ctx, db)
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
