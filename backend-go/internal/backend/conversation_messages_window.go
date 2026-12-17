package backend

import (
	"context"
	"slices"
)

const defaultMessageWindow = 40

type messageWindow struct {
	limit  int
	before *int64
	after  *int64
	around string
}

func parseMessageWindow(r *request) (messageWindow, error) {
	var window messageWindow
	limit, before, after, around := r.query("limit"), r.query("before"), r.query("after"), r.query("around")
	if before != nil && after != nil || around != nil && (before != nil || after != nil) {
		return window, invalid("消息分页参数无效。")
	}
	if around != nil {
		if !uuidPattern.MatchString(*around) {
			return window, messageMissing
		}
		window.around = *around
	}
	if before != nil {
		value, ok := positiveID(*before)
		if !ok {
			return window, invalid("消息分页参数无效。")
		}
		window.before = &value
	}
	if after != nil {
		value, ok := positiveID(*after)
		if !ok {
			return window, invalid("消息分页参数无效。")
		}
		window.after = &value
	}
	if limit != nil {
		value, ok := pageLimit(limit, defaultMessageWindow, 3, false)
		if !ok || value < 1 || value > 100 {
			return window, invalid("消息分页参数无效。")
		}
		window.limit = value
	} else if before != nil || after != nil || around != nil {
		window.limit = defaultMessageWindow
	}
	return window, nil
}

func loadMessageWindow(ctx context.Context, db database, conversationID string, window messageWindow) ([]int64, bool, bool, error) {
	if window.around != "" {
		target, err := visibleTargetPosition(ctx, db, conversationID, window.around)
		if err != nil {
			return nil, false, false, err
		}
		beforeLimit := max(1, (window.limit+1)/2)
		older, err := visiblePositionRows(ctx, db, conversationID, "position <= $2", "DESC", beforeLimit+1, target)
		if err != nil {
			return nil, false, false, err
		}
		hasOlder := len(older) > beforeLimit
		if hasOlder {
			older = older[:beforeLimit]
		}
		slices.Reverse(older)
		afterLimit := max(0, window.limit-len(older))
		newer, err := visiblePositionRows(ctx, db, conversationID, "position > $2", "ASC", afterLimit+1, target)
		if err != nil {
			return nil, false, false, err
		}
		hasNewer := len(newer) > afterLimit
		if hasNewer {
			newer = newer[:afterLimit]
		}
		return append(older, newer...), hasOlder, hasNewer, nil
	}
	if window.before != nil {
		positions, err := visiblePositionRows(ctx, db, conversationID, "position < $2", "DESC", window.limit+1, *window.before)
		if err != nil {
			return nil, false, false, err
		}
		hasOlder := len(positions) > window.limit
		if hasOlder {
			positions = positions[:window.limit]
		}
		slices.Reverse(positions)
		hasNewer, err := visiblePositionExists(ctx, db, conversationID, "position >= $2", *window.before)
		return positions, hasOlder, hasNewer, err
	}
	if window.after != nil {
		positions, err := visiblePositionRows(ctx, db, conversationID, "position > $2", "ASC", window.limit+1, *window.after)
		if err != nil {
			return nil, false, false, err
		}
		hasNewer := len(positions) > window.limit
		if hasNewer {
			positions = positions[:window.limit]
		}
		hasOlder, err := visiblePositionExists(ctx, db, conversationID, "position <= $2", *window.after)
		return positions, hasOlder, hasNewer, err
	}
	positions, err := visiblePositionRows(ctx, db, conversationID, "", "DESC", window.limit+1)
	if err != nil {
		return nil, false, false, err
	}
	hasOlder := len(positions) > window.limit
	if hasOlder {
		positions = positions[:window.limit]
	}
	slices.Reverse(positions)
	return positions, hasOlder, false, nil
}
