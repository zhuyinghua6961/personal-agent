package backend

import (
	"context"
	"net/http"

	"github.com/jackc/pgx/v5"
)

type emailSkillSettings struct {
	ListLimit         int   `json:"listLimit"`
	BatchReadLimit    int   `json:"batchReadLimit"`
	MaxTotalReadLimit int   `json:"maxTotalReadLimit"`
	MaxAttachmentMB   int   `json:"maxAttachmentMB"`
	Revision          int64 `json:"revision"`
}

const (
	emailListLimitMin         = 10
	emailListLimitMax         = 200
	emailBatchReadLimitMin    = 1
	emailBatchReadLimitMax    = 30
	emailMaxTotalReadLimitMin = 1
	emailMaxTotalReadLimitMax = 200
	emailMaxAttachmentMBMin   = 1
	emailMaxAttachmentMBMax   = 50
)

func defaultEmailSkillSettings() emailSkillSettings {
	return emailSkillSettings{
		ListLimit:         50,
		BatchReadLimit:    10,
		MaxTotalReadLimit: 50,
		MaxAttachmentMB:   20,
		Revision:          1,
	}
}

func (s emailSkillSettings) maxAttachmentBytes() int64 {
	mb := s.MaxAttachmentMB
	if mb < emailMaxAttachmentMBMin {
		mb = 20
	}
	return int64(mb) << 20
}

func readEmailSkillSettings(ctx context.Context, db database, lock bool) (emailSkillSettings, error) {
	sql := "SELECT list_limit,batch_read_limit,max_total_read_limit,max_attachment_mb,revision FROM email_skill_settings WHERE singleton"
	if lock {
		sql += " FOR UPDATE"
	}
	var settings emailSkillSettings
	err := db.QueryRow(ctx, sql).Scan(
		&settings.ListLimit,
		&settings.BatchReadLimit,
		&settings.MaxTotalReadLimit,
		&settings.MaxAttachmentMB,
		&settings.Revision,
	)
	if err != nil {
		return defaultEmailSkillSettings(), err
	}
	return settings, nil
}

func (s *Service) getEmailSkillSettings(r *request) error {
	settings, err := readEmailSkillSettings(r.Context(), s.db, false)
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, settings)
}

func (s *Service) updateEmailSkillSettings(r *request) error {
	bad := invalid("请检查邮箱上限配置：列表上限 10–200、单阶段深读 1–30、总深读上限不小于单阶段上限且不超过 200、发信附件上限 1–50 MiB。")
	body, err := r.body(4096, true, bad, llmTooLarge)
	if err != nil {
		return err
	}
	if !allowedFields(body, "listLimit", "batchReadLimit", "maxTotalReadLimit", "maxAttachmentMB", "revision") {
		return bad
	}
	listLimit := int(integer(body["listLimit"], emailListLimitMax))
	batchReadLimit := int(integer(body["batchReadLimit"], emailBatchReadLimitMax))
	maxTotalReadLimit := int(integer(body["maxTotalReadLimit"], emailMaxTotalReadLimitMax))
	maxAttachmentMB := int(integer(body["maxAttachmentMB"], emailMaxAttachmentMBMax))
	revision := integer(body["revision"], 1<<53-1)

	if listLimit < emailListLimitMin || listLimit > emailListLimitMax ||
		batchReadLimit < emailBatchReadLimitMin || batchReadLimit > emailBatchReadLimitMax ||
		maxTotalReadLimit < emailMaxTotalReadLimitMin || maxTotalReadLimit > emailMaxTotalReadLimitMax ||
		maxTotalReadLimit < batchReadLimit ||
		maxAttachmentMB < emailMaxAttachmentMBMin || maxAttachmentMB > emailMaxAttachmentMBMax ||
		revision == 0 {
		return bad
	}

	ctx := r.Context()
	updated, err := asOwner(r, s.db, func(tx pgx.Tx) (emailSkillSettings, error) {
		current, err := readEmailSkillSettings(ctx, tx, true)
		if err != nil {
			return current, err
		}
		if revision != current.Revision {
			return current, problem(409, "REVISION_CONFLICT", "邮箱技能上限配置已更新，请重新加载。")
		}
		if current.ListLimit == listLimit &&
			current.BatchReadLimit == batchReadLimit &&
			current.MaxTotalReadLimit == maxTotalReadLimit &&
			current.MaxAttachmentMB == maxAttachmentMB {
			return current, nil
		}
		next := emailSkillSettings{
			ListLimit:         listLimit,
			BatchReadLimit:    batchReadLimit,
			MaxTotalReadLimit: maxTotalReadLimit,
			MaxAttachmentMB:   maxAttachmentMB,
		}
		err = tx.QueryRow(ctx, `UPDATE email_skill_settings
			SET list_limit=$1,batch_read_limit=$2,max_total_read_limit=$3,max_attachment_mb=$4,revision=revision+1
			WHERE singleton RETURNING revision`,
			listLimit, batchReadLimit, maxTotalReadLimit, maxAttachmentMB).Scan(&next.Revision)
		if err != nil {
			return current, err
		}
		return next, audit(ctx, tx, r.account.ID, r.id, "email.skill.settings", "email-skill-settings", "success", object{
			"previous": object{
				"listLimit":         current.ListLimit,
				"batchReadLimit":    current.BatchReadLimit,
				"maxTotalReadLimit": current.MaxTotalReadLimit,
				"maxAttachmentMB":   current.MaxAttachmentMB,
			},
			"next": object{
				"listLimit":         next.ListLimit,
				"batchReadLimit":    next.BatchReadLimit,
				"maxTotalReadLimit": next.MaxTotalReadLimit,
				"maxAttachmentMB":   next.MaxAttachmentMB,
			},
			"revision": next.Revision,
		}, nil)
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, updated)
}
