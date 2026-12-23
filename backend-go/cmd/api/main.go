package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os/signal"
	"syscall"

	"personal-agent/backend-go/internal/backend"
	"personal-agent/backend-go/internal/timeouts"
)

func run() error {
	if err := timeouts.Validate(); err != nil {
		return err
	}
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
		Addr: address, Handler: service.Handler(), ReadHeaderTimeout: timeouts.Current().Control, IdleTimeout: timeouts.Current().HTTPIdle,
	}
	done := make(chan error, 1)
	go service.MaintainAccountSelfService(ctx)
	go service.MaintainBillingWallets(ctx)
	go service.MaintainMetering(ctx)
	go service.MaintainBillingIntegrity(ctx)
	go service.MaintainPriceSync(ctx)
	go service.MaintainMCPCatalog(ctx)
	go service.MaintainObjectStorage(ctx)
	go service.MaintainConversationShares(ctx)
	go service.MaintainAttachmentDocuments(ctx)
	scheduleDone := make(chan struct{})
	go func() {
		defer close(scheduleDone)
		service.MaintainScheduledTasks(ctx)
	}()
	qqDone := make(chan struct{})
	go func() {
		defer close(qqDone)
		service.MaintainQQ(ctx)
	}()
	defer func() {
		stop()
		<-qqDone
		<-scheduleDone
	}()
	go func() { done <- server.ListenAndServe() }()
	log.Printf("Backend listening at %s", address)
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), timeouts.Current().Control)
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
