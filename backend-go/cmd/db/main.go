package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"golang.org/x/term"

	"personal-agent/backend-go/internal/backend"
	"personal-agent/backend-go/migrations"
)

func run() error {
	args := os.Args[1:]
	if len(args) == 0 {
		return usage()
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	db, err := backend.OpenDB(ctx)
	if err != nil {
		return err
	}
	defer db.Close()
	if args[0] == "import-keycloak" && (len(args) == 1 || len(args) == 2 && args[1] == "--apply") {
		report, err := backend.MigrateKeycloakLogins(ctx, db, len(args) == 2)
		if writeErr := json.NewEncoder(os.Stdout).Encode(report); writeErr != nil && err == nil {
			return writeErr
		}
		return err
	}
	if args[0] == "adopt-feature-settings" && len(args) == 7 {
		adopted, err := backend.AdoptFeatureSettings(ctx, db, args[1:])
		if err == nil {
			if adopted {
				fmt.Println("Feature settings adopted")
			} else {
				fmt.Println("Feature settings already adopted")
			}
		}
		return err
	}
	if args[0] == "set-password" && len(args) == 3 {
		password, err := readPassword()
		if err != nil {
			return err
		}
		return backend.SetAccountPassword(ctx, db, args[1], args[2], password)
	}
	if len(args) != 1 || args[0] != "migrate" && args[0] != "bootstrap-owner" {
		return usage()
	}
	if args[0] == "migrate" {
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

func usage() error {
	return fmt.Errorf("usage: db migrate | bootstrap-owner | import-keycloak [--apply] | set-password ACCOUNT_ID USERNAME | adopt-feature-settings SCHEDULED EMAIL FOLLOW_UPS EXPORTS TABLES ACCOUNTS")
}

func readPassword() (string, error) {
	fd := int(os.Stdin.Fd())
	if term.IsTerminal(fd) {
		fmt.Fprint(os.Stderr, "Password: ")
		password, err := term.ReadPassword(fd)
		fmt.Fprintln(os.Stderr)
		return string(password), err
	}
	password, err := bufio.NewReader(io.LimitReader(os.Stdin, 1025)).ReadString('\n')
	if err != nil && err != io.EOF {
		return "", err
	}
	return strings.TrimSuffix(password, "\n"), nil
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
