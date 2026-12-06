package messaging

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func Enqueue(ctx context.Context, tx pgx.Tx, topic, target string) error {
	_, err := tx.Exec(ctx, `INSERT INTO message_outbox (id,topic,aggregate_id) VALUES ($1,$2,$3)
		ON CONFLICT (topic,aggregate_id) DO NOTHING`, uuid.NewString(), topic, target)
	return err
}
