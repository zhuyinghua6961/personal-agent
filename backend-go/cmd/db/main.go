package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"personal-agent/backend-go/internal/backend"
	"personal-agent/backend-go/migrations"
)

func run() error {
	if len(os.Args) != 2 || (os.Args[1] != "migrate" && os.Args[1] != "bootstrap-owner") {
		return fmt.Errorf("usage: db migrate | bootstrap-owner")
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	db, err := backend.OpenDB(ctx)
	if err != nil {
		return err
	}
	defer db.Close()
	if os.Args[1] == "migrate" {
		applied, err := migrations.Apply(ctx, db)
		if err != nil {
			return err
		}
		if len(applied) == 0 {
			fmt.Println("No pending migrations")
		} else {
			fmt.Println("Applied migrations: " + strings.Join(applied, ", "))
		}
		return nil
	}
	created, err := backend.BootstrapOwner(ctx, db)
	if err != nil {
		return err
	}
	if created {
		fmt.Println("Initial owner provisioned")
	} else {
		fmt.Println("Initial owner already active")
	}
	return nil
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
