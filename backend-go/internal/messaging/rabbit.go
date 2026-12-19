package messaging

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strings"
	"time"

	"github.com/google/uuid"
	amqp "github.com/rabbitmq/amqp091-go"
)

const exchange = "personal-agent.work"
const deadExchange = "personal-agent.dead"

var topics = []string{"conversation.interactive", "conversation.scheduled", "schedule.run", "result.conversation"}

type Work struct {
	Version int    `json:"schemaVersion"`
	ID      string `json:"messageId"`
	Topic   string `json:"type"`
	Target  string `json:"aggregateId"`
}

func Open(ctx context.Context, url string) (*amqp.Connection, error) {
	dial := amqp.Config{Dial: func(network, address string) (net.Conn, error) {
		dialer := net.Dialer{Timeout: 5 * time.Second}
		conn, err := dialer.DialContext(ctx, network, address)
		if err == nil {
			_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
		}
		return conn, err
	}}
	conn, err := amqp.DialConfig(url, dial)
	if err != nil {
		return nil, err
	}
	ch, err := conn.Channel()
	if err == nil {
		err = declare(ch)
		_ = ch.Close()
	}
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	return conn, nil
}

func queue(topic string) string { return "personal-agent." + topic }

func declare(ch *amqp.Channel) error {
	for _, name := range []string{exchange, deadExchange} {
		if err := ch.ExchangeDeclare(name, "direct", true, false, false, false, nil); err != nil {
			return err
		}
	}
	for _, topic := range topics {
		if err := declareTopic(ch, topic); err != nil {
			return err
		}
	}
	return nil
}

func QQTopic(instance uuid.UUID) string { return "im.qq." + instance.String() }

func qqTopic(topic string) bool {
	id, ok := strings.CutPrefix(topic, "im.qq.")
	return ok && validID(id)
}

func declareTopic(ch *amqp.Channel, topic string) error {
	if _, err := ch.QueueDeclare(queue(topic)+".dead", true, false, false, false, amqp.Table{"x-queue-type": "quorum"}); err != nil {
		return err
	}
	if err := ch.QueueBind(queue(topic)+".dead", topic, deadExchange, false, nil); err != nil {
		return err
	}
	args := amqp.Table{"x-queue-type": "quorum", "x-dead-letter-exchange": deadExchange}
	if _, err := ch.QueueDeclare(queue(topic), true, false, false, false, args); err != nil {
		return err
	}
	return ch.QueueBind(queue(topic), topic, exchange, false, nil)
}

type Publisher struct {
	channel  *amqp.Channel
	returns  <-chan amqp.Return
	declared map[string]bool
}

func NewPublisher(conn *amqp.Connection) (*Publisher, error) {
	ch, err := conn.Channel()
	if err != nil {
		return nil, err
	}
	if err := ch.Confirm(false); err != nil {
		_ = ch.Close()
		return nil, err
	}
	return &Publisher{channel: ch, returns: ch.NotifyReturn(make(chan amqp.Return, 1)), declared: make(map[string]bool)}, nil
}

// Send serializes publications on a single channel. Drop the channel on ambiguous outcomes.
func (p *Publisher) Send(ctx context.Context, work Work) error {
	if qqTopic(work.Topic) && !p.declared[work.Topic] {
		if err := declareTopic(p.channel, work.Topic); err != nil {
			return err
		}
		p.declared[work.Topic] = true
	}
	body, err := json.Marshal(work)
	if err != nil {
		return err
	}
	confirmation, err := p.channel.PublishWithDeferredConfirmWithContext(ctx, exchange, work.Topic, true, false, amqp.Publishing{
		ContentType: "application/json", DeliveryMode: amqp.Persistent, MessageId: work.ID, Body: body,
	})
	if err != nil {
		return err
	}
	ok, err := confirmation.WaitContext(ctx)
	if err != nil {
		return err
	}
	if !ok {
		return errors.New("broker rejected publication")
	}
	// For mandatory unroutable messages RabbitMQ sends basic.return before basic.ack.
	select {
	case returned, open := <-p.returns:
		if open {
			return fmt.Errorf("broker returned publication: %d", returned.ReplyCode)
		}
		return errors.New("publication channel closed")
	default:
		return nil
	}
}

func Consume(ctx context.Context, conn *amqp.Connection, topic string, handle func(context.Context, Work, func() error) error, ready ...func() func()) error {
	ch, err := conn.Channel()
	if err != nil {
		return err
	}
	defer ch.Close()
	if qqTopic(topic) {
		if err := declareTopic(ch, topic); err != nil {
			return err
		}
	}
	if err := ch.Qos(1, 0, false); err != nil {
		return err
	}
	deliveries, err := ch.ConsumeWithContext(ctx, queue(topic), "", false, false, false, false, nil)
	if err != nil {
		return err
	}
	if len(ready) > 0 {
		defer ready[0]()()
	}
	for delivery := range deliveries {
		var work Work
		if len(delivery.Body) > 2048 || json.Unmarshal(delivery.Body, &work) != nil ||
			work.Version != 1 || work.Topic != topic || work.ID != delivery.MessageId || !validID(work.ID) || !validID(work.Target) {
			if err := delivery.Reject(false); err != nil {
				return err
			}
			continue
		}
		acked := false
		ack := func() error {
			if acked {
				return nil
			}
			if err := delivery.Ack(false); err != nil {
				return err
			}
			acked = true
			return nil
		}
		if err := handle(ctx, work, ack); err != nil {
			return err
		}
		if err := ack(); err != nil {
			return err
		}
	}
	return ctx.Err()
}

func validID(id string) bool {
	parsed, err := uuid.Parse(id)
	return err == nil && parsed.String() == id
}
