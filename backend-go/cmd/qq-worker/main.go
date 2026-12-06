package main

import (
	"context"
	"encoding/base64"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/google/uuid"

	"personal-agent/backend-go/internal/backend"
	"personal-agent/backend-go/internal/im"
	"personal-agent/backend-go/internal/qqbot"
)

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	client, err := qqbot.New(os.Getenv("QQ_APP_ID"), os.Getenv("QQ_APP_SECRET"))
	if err != nil {
		return err
	}
	instance, err := uuid.Parse(os.Getenv("QQ_INSTANCE_ID"))
	if err != nil {
		return fmt.Errorf("QQ_INSTANCE_ID must be a stable UUID")
	}
	key, err := base64.StdEncoding.DecodeString(os.Getenv("QQ_MEMORY_KEY"))
	if err != nil {
		return fmt.Errorf("QQ_MEMORY_KEY must be base64")
	}
	var acceptAfter time.Time
	if value := os.Getenv("QQ_ACCEPT_AFTER"); value != "" {
		acceptAfter, err = time.Parse(time.RFC3339Nano, value)
		if err != nil {
			return fmt.Errorf("QQ_ACCEPT_AFTER must be RFC3339")
		}
	}
	var rabbitURL string
	switch os.Getenv("QQ_DISPATCH_MODE") {
	case "", "postgres":
	case "rabbitmq":
		rabbitURL = os.Getenv("RABBITMQ_URL")
		if rabbitURL == "" {
			return fmt.Errorf("QQ RabbitMQ dispatch requires RABBITMQ_URL")
		}
	default:
		return fmt.Errorf("QQ_DISPATCH_MODE must be postgres or rabbitmq")
	}
	db, err := backend.OpenDB(ctx)
	if err != nil {
		return err
	}
	defer db.Close()
	store, err := im.NewStore(db, im.Settings{
		Instance: instance, Key: key, AcceptAfter: acceptAfter,
		AppID: os.Getenv("QQ_APP_ID"), RabbitURL: rabbitURL,
		Notice: os.Getenv("QQ_PRIVACY_NOTICE"), NoticeVersion: os.Getenv("QQ_PRIVACY_VERSION"),
	})
	clear(key)
	if err != nil {
		return err
	}
	generate, err := backend.NewQQGenerator(db, os.Getenv("QQ_MODEL_ID"))
	if err != nil {
		return err
	}
	lease, err := store.Activate(ctx)
	if err != nil {
		return err
	}
	defer lease()
	if os.Getenv("QQ_FENCE_RESTORE") == "true" {
		return store.FenceRestore(ctx)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		store.Run(ctx, generate, client.Send)
	}()
	client.Run(ctx, store.Ingest)
	<-done
	return nil
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
