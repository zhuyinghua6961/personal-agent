package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os/signal"
	"syscall"
	"time"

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
	if _, err := db.Exec(ctx, "SELECT 1 FROM accounts LIMIT 0"); err != nil {
		return err
	}
	address, err := backend.ListenAddress()
	if err != nil {
		return err
	}
	service, err := backend.NewService(db)
	if err != nil {
		return err
	}
	defer service.Close()
	server := &http.Server{
		Addr: address, Handler: service.Handler(), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: time.Minute,
	}
	done := make(chan error, 1)
	go service.MaintainAccountSelfService(ctx)
	go service.MaintainObjectStorage(ctx)
	go service.MaintainConversationShares(ctx)
	go service.MaintainAttachmentDocuments(ctx)
	go service.MaintainScheduledTasks(ctx)
	qqDone := make(chan struct{})
	go func() {
		defer close(qqDone)
		service.MaintainQQ(ctx)
	}()
	defer func() {
		stop()
		<-qqDone
	}()
	go func() { done <- server.ListenAndServe() }()
	log.Printf("Backend listening at %s", address)
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdown); err != nil {
			_ = server.Close()
		}
		if err := <-done; !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
