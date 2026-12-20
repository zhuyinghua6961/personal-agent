package backend

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"personal-agent/backend-go/internal/messaging"

	"personal-agent/backend-go/internal/timeouts"
)

const interactiveTopic = "conversation.interactive"

func runPublisher(ctx context.Context, db *pgxpool.Pool, url string) {
	for ctx.Err() == nil {
		if err := publishWork(ctx, db, url); err != nil && ctx.Err() == nil {
			log.Printf("RabbitMQ publisher retrying (%T)", err)
			pause(ctx, time.Second)
		}
	}
}

func publishWork(ctx context.Context, db *pgxpool.Pool, url string) error {
	conn, err := messaging.Open(ctx, url)
	if err != nil {
		return err
	}
	defer conn.Close()
	publisher, err := messaging.NewPublisher(conn)
	if err != nil {
		return err
	}
	stopReady := maintainFeatureRoles(ctx, db, func(context.Context) []string {
		if conn.IsClosed() {
			return nil
		}
		return []string{featurePublisherRole}
	})
	defer stopReady()

	for ctx.Err() == nil && !conn.IsClosed() {
		var work messaging.Work
		var generation int64
		var attempts int
		err := db.QueryRow(ctx, `WITH pending AS (
			SELECT id FROM message_outbox WHERE published_at IS NULL AND available_at<=clock_timestamp()
			AND (claimed_until IS NULL OR claimed_until<=clock_timestamp())
			ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
		) UPDATE message_outbox o SET claimed_until=clock_timestamp()+interval '30 seconds',
			generation=generation+1, attempts=attempts+1 FROM pending WHERE o.id=pending.id
			RETURNING o.id,o.topic,o.aggregate_id,o.generation,o.attempts`).
			Scan(&work.ID, &work.Topic, &work.Target, &generation, &attempts)
		if errors.Is(err, pgx.ErrNoRows) {
			pause(ctx, 100*time.Millisecond)
			continue
		}
		if err != nil {
			return err
		}
		work.Version = 1
		deadline, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
		err = publisher.Send(deadline, work)
		cancel()
		if err != nil {
			delay := time.Second * time.Duration(1<<min(attempts-1, 7))
			_, updateErr := db.Exec(ctx, `UPDATE message_outbox SET claimed_until=NULL,
				available_at=clock_timestamp()+($3::double precision*interval '1 second')
				WHERE id=$1 AND generation=$2`, work.ID, generation, delay.Seconds())
			return errors.Join(err, updateErr)
		}
		if _, err := db.Exec(ctx, `UPDATE message_outbox SET published_at=clock_timestamp(),claimed_until=NULL
			WHERE id=$1 AND generation=$2`, work.ID, generation); err != nil {
			return err
		}
	}
	return ctx.Err()
}

func RunWorkPublisher(ctx context.Context, db *pgxpool.Pool) error {
	url := os.Getenv("RABBITMQ_URL")
	if url == "" {
		return fmt.Errorf("set RABBITMQ_URL to run the work publisher")
	}
	runPublisher(ctx, db, url)
	return nil
}

func consumeWork(ctx context.Context, db *pgxpool.Pool, url, topic string, handle func(context.Context, messaging.Work, func() error) error) {
	for ctx.Err() == nil {
		err := func() error {
			conn, err := messaging.Open(ctx, url)
			if err != nil {
				return err
			}
			defer conn.Close()
			if !oneOf(topic, scheduledConversationTopic, scheduledRunTopic, scheduledDeliveryTopic) {
				return messaging.Consume(ctx, conn, topic, handle)
			}
			return messaging.Consume(ctx, conn, topic, handle, func() func() {
				return maintainFeatureRoles(ctx, db, func(context.Context) []string {
					if conn.IsClosed() {
						return nil
					}
					return []string{topic}
				})
			})
		}()
		if ctx.Err() == nil {
			log.Printf("RabbitMQ consumer %s reconnecting (%T)", topic, err)
			pause(ctx, 2*time.Second)
		}
	}
}

func recoverInteractiveWork(ctx context.Context, db *pgxpool.Pool) error {
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		turn, err := nextTurn(ctx, tx, true)
		if err != nil {
			return err
		}
		if turn != nil {
			requeued, err := recoverExpiredTurn(ctx, tx, turn)
			if err != nil {
				return err
			}
			if requeued {
				if err := redispatchInteractiveTurn(ctx, tx, turn.TurnID); err != nil {
					return err
				}
			}
		}
		_, err = tx.Exec(ctx, `WITH due AS (
			SELECT t.id FROM conversation_turns t LEFT JOIN message_outbox o
				ON o.topic='conversation.interactive' AND o.aggregate_id=t.id
			WHERE t.status='queued' AND t.dispatch_kind='interactive'
				AND (o.id IS NULL OR o.published_at<=clock_timestamp()-interval '60 seconds')
			ORDER BY t.queued_at,t.id LIMIT 50 FOR UPDATE OF t SKIP LOCKED
		) INSERT INTO message_outbox (id,topic,aggregate_id)
			SELECT gen_random_uuid(),'conversation.interactive',id FROM due
			ON CONFLICT (topic,aggregate_id) DO UPDATE SET published_at=NULL,claimed_until=NULL,
				generation=message_outbox.generation+1,available_at=clock_timestamp()
			WHERE message_outbox.published_at<=clock_timestamp()-interval '60 seconds'`)
		return err
	})
}

func redispatchInteractiveTurn(ctx context.Context, tx pgx.Tx, turnID string) error {
	_, err := tx.Exec(ctx, `INSERT INTO message_outbox(id,topic,aggregate_id)
		VALUES(gen_random_uuid(),$1,$2) ON CONFLICT (topic,aggregate_id) DO UPDATE SET
		published_at=NULL,claimed_until=NULL,available_at=clock_timestamp(),
		generation=message_outbox.generation+1`, interactiveTopic, turnID)
	return err
}
